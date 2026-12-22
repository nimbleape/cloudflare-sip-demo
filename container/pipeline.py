"""Builds the one pipeline: RNNoise -> STT -> OpenAI-shaped LLM -> Deepgram Aura, all answered by our Worker at AI_BASE.

The STT is Deepgram Flux, which also decides the turns, or (turns="smart") Deepgram Nova-3 with the turns decided here
by Silero VAD and Smart Turn.

The services are stock Pipecat classes pointed at the Worker. The API keys are dummies: there are none in the container.
"""

import aiohttp
from loguru import logger

from pipecat.adapters.llm.schemas.function_schema import FunctionSchema
from pipecat.adapters.llm.schemas.tools_schema import ToolsSchema
from pipecat.frames.frames import EndFrame, TTSSpeakFrame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.services.deepgram.flux.stt import DeepgramFluxSTTService
from pipecat.services.deepgram.stt import DeepgramSTTService
from pipecat.services.deepgram.tts import DeepgramHttpTTSService
from pipecat.services.llm_service import FunctionCallParams
from pipecat.services.openai.llm import OpenAILLMService
from pipecat.transports.base_transport import BaseTransport
from pipecat.turns.user_stop import TurnAnalyzerUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import ExternalUserTurnStrategies, UserTurnStrategies

import turns as local_turns
from noise_suppression import NoiseSuppressor
from recording import Recorder

DUMMY_KEY = "worker-has-the-real-one"
TOOL_TIMEOUT_SECS = 10.0
LLM_ERROR_APOLOGY = "Sorry, I had a problem there. Could you say that again?"
LLM_ERROR_CLOSING = "Sorry, I'm having technical trouble. Please call back later. Goodbye."


def _tools_schema(raw_tools: list[dict]) -> ToolsSchema:
    """OpenAI function tools -> Pipecat's schema (the OpenAI adapter turns them back into the same thing)."""
    schemas = []
    for tool in raw_tools:
        fn = tool.get("function") or tool
        params = fn.get("parameters") or {}
        schemas.append(
            FunctionSchema(
                name=fn["name"],
                description=fn.get("description") or "",
                properties=params.get("properties") or {},
                required=params.get("required") or [],
            )
        )
    return ToolsSchema(standard_tools=schemas)


def _tool_handler(http: aiohttp.ClientSession, ai_base: str):
    async def run_tool(params: FunctionCallParams):
        """The Worker runs the tool; the model always gets an answer, even if that is an error."""
        name = params.function_name
        try:
            async with http.post(f"{ai_base}/tool/{name}", json=dict(params.arguments)) as r:
                r.raise_for_status()
                result = await r.json(content_type=None)
        except Exception as e:  # noqa: BLE001 - anything that went wrong is the tool's result
            logger.warning(f"Tool {name} failed: {type(e).__name__}: {e}")
            result = {"error": "the tool did not respond"}
        logger.info(f"Tool {name}({dict(params.arguments)}) -> {str(result)[:200]}")
        await params.result_callback(result)

    return run_tool


def build_pipeline(
    transport: BaseTransport, session: dict, http: aiohttp.ClientSession, ai_base: str, sample_rate: int,
    denoise: bool = True, smart: bool = False, recorder: Recorder | None = None,
    on_ready=None, out_rate: int | None = None,
) -> PipelineWorker:
    """The worker has a `begin()` coroutine that greets (and starts recording). It runs as soon as the pipeline is up,
    unless on_ready is given: then that is called instead, and the server calls begin() when the call is answered.
    """
    if smart:
        # An http:// base makes the Deepgram SDK use ws://, which the Worker intercepts.
        stt = DeepgramSTTService(
            api_key=DUMMY_KEY,
            base_url=ai_base,
            sample_rate=local_turns.RATE,
            settings=DeepgramSTTService.Settings(model="nova-3", language="en", smart_format=True, punctuate=True),
        )
        user_params = LLMUserAggregatorParams(
            vad_analyzer=local_turns.vad,
            user_turn_strategies=UserTurnStrategies(
                stop=[TurnAnalyzerUserTurnStopStrategy(turn_analyzer=local_turns.turn)]
            ),
        )
    else:
        stt = DeepgramFluxSTTService(
            api_key=DUMMY_KEY, url=f"{ai_base.replace('http', 'ws', 1)}/flux", sample_rate=sample_rate
        )
        # Flux decides when the caller starts and stops talking. Passed explicitly because Pipecat's defaults would
        # load Silero VAD and Smart Turn.
        user_params = LLMUserAggregatorParams(user_turn_strategies=ExternalUserTurnStrategies())
    llm = OpenAILLMService(
        api_key=DUMMY_KEY,
        base_url=f"{ai_base}/v1",
        settings=OpenAILLMService.Settings(
            model=session["llm_model"], system_instruction=session["system_prompt"]
        ),
    )
    tts = DeepgramHttpTTSService(
        api_key=DUMMY_KEY,
        base_url=ai_base,
        aiohttp_session=http,
        sample_rate=out_rate or sample_rate,
        settings=DeepgramHttpTTSService.Settings(voice=f"aura-2-{session['voice']}-en"),
    )

    tools = _tools_schema(session.get("tools") or [])
    run_tool = _tool_handler(http, ai_base)
    for schema in tools.standard_tools:
        llm.register_function(schema.name, run_tool, timeout_secs=TOOL_TIMEOUT_SECS)

    # Some chat templates insist that the first message is from the user, and the greeting is the assistant's.
    context = LLMContext(
        messages=[{"role": "user", "content": "(The caller has just connected.)"}], tools=tools
    )
    aggregators = LLMContextAggregatorPair(context, user_params=user_params)

    worker = PipelineWorker(
        Pipeline([
            transport.input(),
            *([NoiseSuppressor(sample_rate)] if denoise else []),
            *([local_turns.Downsample()] if smart else []),
            stt,
            aggregators.user(),
            llm,
            tts,
            transport.output(),
            *([recorder.processor] if recorder else []),
            aggregators.assistant(),
        ]),
        params=PipelineParams(audio_in_sample_rate=local_turns.RATE if smart else sample_rate, audio_out_sample_rate=out_rate or sample_rate),
        enable_rtvi=False,  # on by default
        idle_timeout_secs=None,  # max_call_seconds is the limit
    )

    async def begin():
        if recorder:
            await recorder.start()
        # Spoken as written (TTS, not the LLM) and recorded in the context as the assistant's first message.
        if session.get("greeting"):
            notice = (session.get("recording_notice") or "") if recorder else ""
            greeting = TTSSpeakFrame(f"{session['greeting']} {notice}".strip())
            greeting.interruptible = not notice  # the caller has to hear that they are being recorded
            await worker.queue_frame(greeting)

    worker.begin = begin

    @worker.event_handler("on_pipeline_started")
    async def started(_worker, _frame):
        await (on_ready or begin)()

    llm_errors = 0

    @llm.event_handler("on_error")
    async def on_llm_error(_llm, error):
        """Don't leave the caller in silence: apologise once, and end the call if it happens again."""
        nonlocal llm_errors
        llm_errors += 1
        logger.warning(f"LLM error {llm_errors}: {error}")
        if llm_errors == 1:
            await worker.queue_frame(TTSSpeakFrame(LLM_ERROR_APOLOGY))
        elif llm_errors == 2:
            await worker.queue_frames([TTSSpeakFrame(LLM_ERROR_CLOSING), EndFrame(reason="llm_error")])

    @aggregators.user().event_handler("on_user_turn_stopped")
    async def on_user_turn(_aggregator, _strategy, message):
        logger.info(f"Caller: {message.content}")

    @aggregators.assistant().event_handler("on_assistant_turn_stopped")
    async def on_assistant_turn(_aggregator, message):
        logger.info(f"Agent: {message.content}")

    return worker
