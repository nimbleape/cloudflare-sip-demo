from xml.sax.saxutils import escape as esc
INK="#1f2937"; MUTE="#6b7280"; LINE="#cbd5e1"; BG="#fafaf9"
CF="#f6821f"; CFT="#fff3e6"; WA="#1fa855"; WAT="#e6f7ed"; PH="#475569"; PHT="#eef2f7"; AG="#7c3aed"; AGT="#f1eafe"; BAD="#dc2626"; BADT="#fdecec"; OK="#16a34a"; OKT="#e8f7ee"
FONT="Inter,-apple-system,'Segoe UI',Helvetica,Arial,sans-serif"
class S:
    def __init__(s,w,h,title):
        s.w,s.h=w,h; s.o=[]
        s.o.append(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" font-family="{FONT}" role="img" aria-label="{esc(title)}">')
        s.o.append('<defs>'+''.join(f'<marker id="a{n}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="{c}"/></marker>' for n,c in [("k",MUTE),("o",CF),("g",WA),("p",AG),("r",BAD),("n",OK)])+'</defs>')
        s.o.append(f'<rect x="1" y="1" width="{w-2}" height="{h-2}" rx="16" fill="{BG}" stroke="{LINE}"/>')
    def t(s,x,y,txt,size=14,c=INK,w=400,anchor="middle",mono=False,italic=False):
        f=" font-family=\"ui-monospace,SFMono-Regular,Menlo,monospace\"" if mono else ""
        it=' font-style="italic"' if italic else ""
        s.o.append(f'<text x="{x}" y="{y}" font-size="{size}" fill="{c}" font-weight="{w}" text-anchor="{anchor}"{f}{it}>{esc(txt)}</text>')
    def box(s,x,y,w,h,title,sub=None,fill="#fff",stroke=LINE,tc=INK,r=12,sw=1.5,dash=False,subs=None):
        d=' stroke-dasharray="5 4"' if dash else ""
        s.o.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" fill="{fill}" stroke="{stroke}" stroke-width="{sw}"{d}/>')
        lines=[title]+([sub] if sub else [])+(subs or [])
        total=len(lines); top=y+h/2-(total-1)*10-1
        for i,l in enumerate(lines):
            if i==0: s.t(x+w/2,top+5,l,14,tc,650)
            else: s.t(x+w/2,top+i*19+5,l,12,MUTE,400)
    def arrow(s,x1,y1,x2,y2,c="k",dash=False,sw=2):
        col={"k":MUTE,"o":CF,"g":WA,"p":AG,"r":BAD,"n":OK}[c]; d=' stroke-dasharray="6 5"' if dash else ""
        s.o.append(f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="{col}" stroke-width="{sw}"{d} marker-end="url(#a{c})"/>')
    def path(s,d,c="k",dash=False,sw=2):
        col={"k":MUTE,"o":CF,"g":WA,"p":AG,"r":BAD,"n":OK}[c]; da=' stroke-dasharray="6 5"' if dash else ""
        s.o.append(f'<path d="{d}" fill="none" stroke="{col}" stroke-width="{sw}"{da} marker-end="url(#a{c})"/>')
    def label(s,x,y,txt,c=MUTE,size=12): s.t(x,y,txt,size,c,600)
    def chip(s,x,y,w,txt,fill,stroke,tc=INK,h=30,dash=False,mono=False):
        d=' stroke-dasharray="4 3"' if dash else ""
        s.o.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{h/2}" fill="{fill}" stroke="{stroke}" stroke-width="1.5"{d}/>')
        s.t(x+w/2,y+h/2+5,txt,13,tc,600,mono=mono)
    def save(s,name):
        s.o.append('</svg>'); open(name,'w').write("\n".join(s.o))

# ---- A1: SIP call path (post 1)
d=S(1060,310,"A phone call travels from the phone network through Twilio and Asterisk to Cloudflare SIP, the SFU and your Worker")
d.label(215,42,"CARRIER AND YOUR BOX"); d.label(790,42,"CLOUDFLARE")
d.o.append(f'<rect x="548" y="54" width="480" height="196" rx="14" fill="{CFT}" stroke="{CF}" stroke-width="1.5" stroke-dasharray="6 4"/>')
xs=[28,196,364,562,742,884]; ws=[130,130,150,150,120,130]
d.box(28,100,130,100,"Phone","PSTN",PHT,PH)
d.box(196,100,130,100,"Twilio","SIP trunk",PHT,PH)
d.box(364,100,160,100,"Asterisk","holds the digest",PHT,PH,subs=["password"])
d.box(566,100,150,100,"Cloudflare SIP","INVITE, 401,","#fff",CF,subs=["signed webhook"])
d.box(744,100,120,100,"SFU","caller = a track","#fff",CF)
d.box(892,100,124,100,"Worker + DO","accept, mix,","#fff",CF,subs=["speech in/out"])
for a,b in [(158,196),(326,364),(524,566),(716,744),(864,892)]: d.arrow(a+2,150,b-2,150)
d.t(530,282,"Calls reach Cloudflare through a box you control, because it has to answer the digest challenge.",13,MUTE,400)
d.save("sip-call-path.svg")

# ---- A2: per-call mixes (post 1)
d=S(1060,350,"Every caller has their own mix: the other phones, the browser microphones and, for one caller only, a spoken announcement")
d.label(120,44,"EACH CALLER"); d.label(560,44,"HEARS THIS MIX"); d.label(930,44,"")
rows=[("Phone A",["Phone B","Phone C","Browser mic"],[("Announcement","only A, while it plays")]),("Phone B",["Phone A","Phone C","Browser mic"],[]),("Phone C",["Phone A","Phone B","Browser mic"],[])]
for i,(who,hear,extra) in enumerate(rows):
    y=62+i*86
    d.box(28,y,184,66,who,None,PHT,PH)
    d.arrow(214,y+33,258,y+33,"o")
    d.o.append(f'<rect x="262" y="{y}" width="770" height="66" rx="12" fill="#fff" stroke="{CF}" stroke-width="1.5"/>')
    x=282
    for h in hear:
        w=34+len(h)*8; d.chip(x,y+18,w,h,PHT if "Phone" in h else WAT if "Browser" in h else PHT,PH if "Phone" in h else WA); x+=w+12
    for name,note in extra:
        w=34+len(name)*8; d.chip(x,y+18,w,name,AGT,AG,dash=True); x+=w+12; d.t(x+4,y+38,note,12,MUTE,400,anchor="start")
d.t(530,334,"A mix belongs to one call, so you can send audio to one caller and nobody else.",13,MUTE,400)
d.save("per-call-mix.svg")

# ---- B1: one agent, two doors (post 2)
d=S(1060,520,"Phone calls and WhatsApp calls both arrive in the SFU, reach their own Durable Object, and share one voice agent that uses Workers AI")
d.label(150,40,"WAYS IN"); d.label(560,40,"CLOUDFLARE")
d.o.append(f'<rect x="290" y="52" width="740" height="410" rx="14" fill="{CFT}" stroke="{CF}" stroke-width="1.5" stroke-dasharray="6 4"/>')
d.box(28,92,236,96,"Phone","Twilio, Asterisk, then SIP",PHT,PH)
d.box(28,284,236,96,"WhatsApp","Meta webhook + SDP offer",WAT,WA)
d.box(318,92,160,96,"SIP dial-in","track + signed webhook","#fff",CF)
d.box(318,284,160,96,"SFU session","one bidirectional line","#fff",CF)
d.box(530,92,170,96,"AgentCall","Durable Object","#fff",CF)
d.box(530,284,170,96,"WhatsAppCall","Durable Object","#fff",CF)
d.arrow(266,140,316,140); d.arrow(266,332,316,332,"g")
d.arrow(480,140,528,140,"o"); d.arrow(480,332,528,332,"g")
d.o.append(f'<rect x="752" y="150" width="130" height="130" rx="14" fill="{AGT}" stroke="{AG}" stroke-width="2"/>')
d.t(817,205,"VoiceAgent",15,AG,700); d.t(817,226,"one class,",12,MUTE); d.t(817,243,"two doors",12,MUTE)
d.path("M702 140 C730 140 730 190 750 200","p"); d.path("M702 332 C730 332 730 240 750 230","p")
for i,(a,b) in enumerate([("Flux","speech to text"),("phonellm-mini","the LLM"),("Aura 2","text to speech"),("Tools","lookups")]):
    y=96+i*88
    d.box(916,y,102,68,a,b,"#fff",CF,r=10)
    d.arrow(884,215,914,y+34,"p",sw=1.5)
d.label(967,84,"WORKERS AI",CF,11)
d.t(530,500,"Same agent, same limits: one minute per call, five calls at a time.",13,MUTE,400)
d.save("one-agent-two-doors.svg")

# ---- B2: three attempts (post 2)
d=S(1060,430,"Three attempts to connect WhatsApp to the SFU: two ICE-lite agents never connect, a passive DTLS answer stalls, and an active answer works")
cards=[("1","Normal session",BAD,BADT,"no audio","Both sides answer a=ice-lite.","Neither sends the first check.",("Meta","ice-lite"),("SFU","ice-lite")),
       ("2","thirdparty=true",BAD,BADT,"no audio","SFU now sends ICE checks,","but answers setup:passive.","Both wait for a DTLS handshake.",("Meta","ice-lite, expects active"),("SFU","full ICE, passive")),
       ("3","thirdparty=true + strip ice-lite",OK,OKT,"audio both ways","SFU answers setup:active","and starts the DTLS handshake.","",("Meta","ice-lite, server"),("SFU","full ICE, DTLS client"))]
for i,c in enumerate(cards):
    x=24+i*346; w=326
    num,title,col,tint,res=c[0],c[1],c[2],c[3],c[4]
    d.o.append(f'<rect x="{x}" y="24" width="{w}" height="382" rx="14" fill="#fff" stroke="{col}" stroke-width="1.8"/>')
    d.o.append(f'<circle cx="{x+30}" cy="56" r="14" fill="{col}"/>'); d.t(x+30,61,num,14,"#fff",700)
    d.t(x+54,61,title,14.5,INK,700,anchor="start")
    d.box(x+22,92,w-44,54,c[-2][0],c[-2][1],WAT,WA,r=10)
    d.box(x+22,196,w-44,54,c[-1][0],c[-1][1],"#fff",CF,r=10)
    sym,k=("✕","r") if col==BAD else ("✓","n")
    if col==BAD:
        d.arrow(x+w/2-40,148,x+w/2-40,194,"r",dash=True); d.arrow(x+w/2+40,194,x+w/2+40,148,"r",dash=True)
        d.t(x+w/2,176,"?",15,BAD,700)
    else:
        d.arrow(x+w/2-40,194,x+w/2-40,148,"n"); d.arrow(x+w/2+40,148,x+w/2+40,194,"n"); d.t(x+w/2,176,"ICE + DTLS",11,OK,700)
    ls=[l for l in c[5:8] if isinstance(l,str) and l]
    for j,l in enumerate(ls): d.t(x+w/2,286+j*20,l,12.5,MUTE,400)
    d.chip(x+w/2-80,344,160,("✕  "+res) if col==BAD else ("✓  "+res),tint,col,col,h=34)
d.save("three-attempts.svg")

# ---- B3: sequence (post 2)
d=S(1060,590,"The sequence of a WhatsApp call: Meta sends an offer, the Worker strips ice-lite, the SFU answers as a DTLS client, and audio flows both ways")
cols=[("WhatsApp / Meta",150,WA,WAT),("Worker + DO",520,PH,PHT),("Realtime SFU",900,CF,CFT)]
for n,x,c,t in cols:
    d.box(x-90,22,180,44,n,None,t,c,r=10)
    d.o.append(f'<line x1="{x}" y1="68" x2="{x}" y2="568" stroke="{LINE}" stroke-width="2" stroke-dasharray="4 5"/>')
def msg(y,x1,x2,txt,sub=None,c="k",dash=False):
    d.arrow(x1,y,x2+(-4 if x2>x1 else 4),y,c,dash)
    d.t((x1+x2)/2,y-9,txt,13,INK,650)
    if sub: d.t((x1+x2)/2,y+17,sub,11.5,MUTE,400,mono=True)
msg(106,150,520,"1  call webhook + SDP offer","a=ice-lite  ·  a=setup:actpass","g")
d.o.append(f'<rect x="372" y="140" width="296" height="38" rx="10" fill="{AGT}" stroke="{AG}" stroke-width="1.5"/>'); d.t(520,164,"2  strip the a=ice-lite line",13,AG,700)
msg(214,520,900,"3  new session ?thirdparty=true","publish offer, bidirectional \"wa-mic\"","o")
msg(280,900,520,"4  answer","no ice-lite  ·  a=setup:active","o")
msg(346,520,150,"5  pre_accept, then accept","same SDP both times","g")
d.o.append(f'<rect x="150" y="382" width="750" height="52" rx="12" fill="{OKT}" stroke="{OK}" stroke-width="1.5"/>')
d.t(525,404,"6  ICE checks from the SFU, DTLS handshake (SFU is the client), then audio",13,OK,700)
d.t(525,423,"media flows between WhatsApp and the SFU",12,MUTE,400)
msg(476,520,900,"7  egress adapter on wa-mic","retry until the track exists","o")
msg(542,520,900,"8  pull the agent into #wa-mic","same line, no renegotiation","p")
d.save("whatsapp-handshake.svg")

# ---- C1: one container per call (post 3)
d=S(1060,480,"A call arrives over a WebSocket at a Worker and a Durable Object, which starts one container running Pipecat. The container has no internet and reaches Workers AI only through a Worker that holds the AI binding")
d.label(98,40,"CALLER"); d.label(620,40,"CLOUDFLARE")
d.o.append(f'<rect x="200" y="52" width="832" height="372" rx="14" fill="{CFT}" stroke="{CF}" stroke-width="1.5" stroke-dasharray="6 4"/>')
d.box(28,104,140,104,"Caller","WebSocket,",PHT,PH,subs=["raw audio"])
d.box(222,104,130,104,"Worker","routes the call","#fff",CF)
d.box(388,104,156,104,"Durable Object","one per call:","#fff",CF,subs=["starts the container"])
for a,b in [(168,222),(352,388),(544,580)]:
    d.arrow(a+2,144,b-2,144); d.arrow(b-2,168,a+2,168)
d.o.append(f'<rect x="580" y="72" width="432" height="180" rx="14" fill="#fff" stroke="{PH}" stroke-width="2"/>')
d.t(796,98,"Container: one per call, internet off",14,INK,700)
for i,(a,b,fill,stroke,tc) in enumerate([("rnnoise-go","our RNNoise",AGT,AG,AG),("Flux","hears","#fff",CF,INK),("LLM","thinks","#fff",CF,INK),("Aura","speaks","#fff",CF,INK)]):
    x=594+i*104
    d.box(x,118,88,72,a,b,fill,stroke,tc,r=10)
    if i: d.arrow(x-15,154,x-1,154,"k",sw=1.5)
d.t(796,218,"Pipecat 1.15.0, unpatched",12.5,MUTE,600)
d.t(796,237,"records caller and agent",12,MUTE,400)
d.box(580,316,220,84,"AiProxy (Worker)","holds the AI binding","#fff",CF)
d.box(846,316,166,84,"Workers AI","Flux, LLM, Aura 2","#fff",CF)
d.arrow(668,254,668,314,"o"); d.arrow(712,314,712,254,"o")
d.t(724,282,"http://ai.internal",12,CF,700,anchor="start"); d.t(724,299,"no keys",12,MUTE,400,anchor="start")
d.arrow(802,346,844,346,"o"); d.arrow(844,370,802,370,"o")
d.path("M578 358 L466 358 L466 212","p")
d.t(522,348,"recording",12,AG,700); d.t(454,292,"kept for a day",12,MUTE,400,anchor="end")
d.t(530,456,"The call gets a whole Linux box to itself, and nothing secret goes inside it.",13,MUTE,400)
d.save("pipecat-container.svg")
