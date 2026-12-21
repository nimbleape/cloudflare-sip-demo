export type Track = { sessionId: string; trackName: string };

export type CallState = {
  status: string;
  callId: string;
  destination?: string;
  sipFrom?: string;
  callsIngress?: Track;
  terminatedReason?: string;
};

export class SfuError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`${status} ${code}`);
  }
}

type Json = Record<string, any>;

/** Thin client for the Realtime SFU REST API and its SIP call-control endpoints. */
export class Sfu {
  readonly #base: string;
  readonly #auth: string;

  constructor(appId: string, appSecret: string) {
    this.#base = `https://rtc.live.cloudflare.com/v1/apps/${encodeURIComponent(appId)}`;
    this.#auth = `Bearer ${appSecret}`;
  }

  async #req(method: string, path: string, body?: Json): Promise<Json> {
    const res = await fetch(this.#base + path, {
      method,
      headers: { Authorization: this.#auth, ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    let data: Json = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new SfuError(res.status, "invalid_response");
    }
    if (!res.ok || data.errorCode) {
      console.error("sfu error", method, path, res.status, text.slice(0, 300));
      throw new SfuError(res.status, data.errorCode ?? "upstream_error");
    }
    return data;
  }

  // ---- media plane ----

  /** `thirdparty` makes the SFU a full ICE agent that can take the DTLS client role, as an external WebRTC peer (e.g. WhatsApp) needs. */
  async newSession(thirdparty = false): Promise<string> {
    return (await this.#req("POST", thirdparty ? "/sessions/new?thirdparty=true" : "/sessions/new")).sessionId;
  }

  /** Publish a browser track. The offer comes from the browser; returns the SFU answer. */
  async publish(sessionId: string, offerSdp: string, mid: string, trackName: string) {
    const data = await this.#req("POST", `/sessions/${sessionId}/tracks/new`, {
      sessionDescription: { type: "offer", sdp: offerSdp },
      tracks: [{ location: "local", mid, trackName }],
    });
    this.#trackOk(data);
    return data.sessionDescription.sdp as string;
  }

  /**
   * Publish a peer whose offer has ONE sendrecv audio line (WhatsApp's), as a bidirectional transceiver:
   * the same line can later be pulled into without the SFU sending an offer. Returns the SFU's answer.
   */
  async publishBidirectional(sessionId: string, offerSdp: string, mid: string, trackName: string) {
    const data = await this.#req("POST", `/sessions/${sessionId}/tracks/new`, {
      sessionDescription: { type: "offer", sdp: offerSdp },
      tracks: [{ location: "local", mid, trackName, bidirectionalMediaStream: true }],
    });
    this.#trackOk(data);
    if (data.requiresImmediateRenegotiation) throw new SfuError(200, "unexpected_renegotiation");
    return data.sessionDescription.sdp as string;
  }

  /**
   * Pull a remote track into a transceiver that is already negotiated (published with `publishBidirectional`
   * as `localTrackName`). The SFU sends no offer and nothing has to be renegotiated.
   * Fails with status 425 until the peer's PeerConnection is connected.
   */
  async pullInto(sessionId: string, localTrackName: string, remote: Track) {
    const data = await this.#req("POST", `/sessions/${sessionId}/tracks/new`, {
      tracks: [{ location: "remote", ...remote, mid: `#${localTrackName}`, kind: "audio" }],
    });
    this.#trackOk(data);
    if (data.requiresImmediateRenegotiation) throw new SfuError(200, "unexpected_renegotiation");
  }

  /** Subscribe a fresh session to a remote track. Returns an offer the browser must answer. */
  async subscribe(track: Track) {
    const sessionId = await this.newSession();
    const data = await this.#req("POST", `/sessions/${sessionId}/tracks/new`, {
      tracks: [{ location: "remote", ...track }],
    });
    const result = this.#trackOk(data);
    return { sessionId, mid: result.mid as string, sdp: data.sessionDescription.sdp as string };
  }

  async answer(sessionId: string, sdp: string) {
    await this.#req("PUT", `/sessions/${sessionId}/renegotiate`, {
      sessionDescription: { type: "answer", sdp },
    });
  }

  async closeTrack(sessionId: string, mid: string) {
    await this.#req("PUT", `/sessions/${sessionId}/tracks/close`, { tracks: [{ mid }], force: true });
  }

  #trackOk(data: Json): Json {
    const result = data.tracks?.[0];
    if (!result) throw new SfuError(200, "invalid_response");
    if (result.errorCode) throw new SfuError(200, result.errorCode);
    return result;
  }

  // ---- WebSocket media adapters (SFU connects out to *our* wss endpoint) ----

  /** SFU track fed by audio we send over a WebSocket. Used to put generated speech into a mix. */
  async createIngestAdapter(endpoint: string, trackName: string) {
    const data = await this.#req("POST", "/adapters/websocket/new", {
      tracks: [{ location: "local", trackName, endpoint, inputCodec: "pcm" }],
    });
    console.log("ingest adapter response", JSON.stringify(data));
    const result = this.#trackOk(data);
    return { sessionId: (data.sessionId ?? result.sessionId) as string, raw: data };
  }

  /** Stream an existing SFU track (e.g. the caller's) out to a WebSocket of ours. */
  async createEgressAdapter(track: Track, endpoint: string) {
    const data = await this.#req("POST", "/adapters/websocket/new", {
      tracks: [{ location: "remote", ...track, endpoint, outputCodec: "pcm" }],
    });
    console.log("egress adapter response", JSON.stringify(data));
    const result = this.#trackOk(data);
    return { adapterId: (result.adapterId ?? data.adapterId) as string | undefined, raw: data };
  }

  async closeAdapter(adapterId: string) {
    const data = await this.#req("POST", "/adapters/websocket/close", { tracks: [{ adapterId }] });
    console.log("close adapter response", JSON.stringify(data));
  }

  // ---- SIP call control ----

  getCall(callId: string): Promise<CallState> {
    return this.#req("GET", `/sip/calls/${encodeURIComponent(callId)}`) as Promise<CallState>;
  }

  acceptCall(callId: string, inputs: Track[]): Promise<CallState> {
    return this.#req("POST", `/sip/calls/${encodeURIComponent(callId)}/accept`, {
      initialMixConfig: { inputs },
    }) as Promise<CallState>;
  }

  async rejectCall(callId: string, statusCode: number, reason: string) {
    await this.#req("POST", `/sip/calls/${encodeURIComponent(callId)}/reject`, { statusCode, reason });
  }

  async setMix(callId: string, requestId: string, inputs: Track[]) {
    await this.#req("POST", `/sip/calls/${encodeURIComponent(callId)}/mix`, {
      requestId,
      mixConfig: { inputs },
    });
  }

  async terminateCall(callId: string, reason: string) {
    await this.#req("POST", `/sip/calls/${encodeURIComponent(callId)}/terminate`, { reason });
  }
}
