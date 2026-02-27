import { useState, useEffect, useRef, useCallback } from "react";

const HELIUS_API_KEY = "86c96f41-2880-401c-a197-0e9f9f93ee5f";
const HELIUS_RPC     = `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`;
const DEX_API        = "https://api.dexscreener.com";
const SCAN_INTERVAL  = 60000;

const SEARCH_TERMS = [
  "sol","pepe","cat","dog","moon","baby","mini","trump","elon","doge",
  "frog","chad","pump","gem","inu","bonk","wif","meme","ai","agent",
  "pnut","goat","zeus","wojak","based","turbo","cope","shib","floki",
  "grok","degen","ape","rick","morty","shark","penguin","bear","bull",
  "santa","jesus","satoshi","nakamoto","solana","raydium","jup","pyth",
];

async function safeGet(url, params = {}) {
  try {
    const q = new URLSearchParams(params).toString();
    const r = await fetch(q ? `${url}?${q}` : url);
    return await r.json();
  } catch { return {}; }
}
async function safePost(url, body) {
  try {
    const r = await fetch(url, { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(body) });
    return await r.json();
  } catch { return {}; }
}
async function heliusRpc(method, params) {
  return safePost(HELIUS_RPC, { jsonrpc:"2.0", id:1, method, params });
}
function ageString(ms) {
  if (!ms) return "?";
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 60)   return `${m}m`;
  if (m < 1440) return `${Math.floor(m/60)}h ${m%60}m`;
  return `${Math.floor(m/1440)}d`;
}
function fmtUsd(n) {
  if (!n) return "$0";
  if (n >= 1_000_000) return `$${(n/1_000_000).toFixed(1)}M`;
  if (n >= 1_000)     return `$${(n/1_000).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}
function pctColor(v) {
  if (v > 0) return "#00ff88";
  if (v < 0) return "#ff4466";
  return "#aaa";
}

async function fetchAllPairs() {
  const seen = new Map();
  try {
    const d = await safeGet(`${DEX_API}/latest/dex/tokens/solana`);
    (d.pairs||[]).forEach(p => { if(p.pairAddress) seen.set(p.pairAddress, p); });
  } catch {}
  const chunks = [];
  for (let i = 0; i < SEARCH_TERMS.length; i += 5) chunks.push(SEARCH_TERMS.slice(i, i+5));
  for (const chunk of chunks) {
    await Promise.all(chunk.map(async term => {
      try {
        const d = await safeGet(`${DEX_API}/latest/dex/search`, { q: term });
        (d.pairs||[]).filter(p => p.chainId==="solana").forEach(p => { if(p.pairAddress) seen.set(p.pairAddress, p); });
      } catch {}
    }));
  }
  try {
    const d = await safeGet(`${DEX_API}/latest/dex/tokens/trending`);
    (d.pairs||[]).filter(p => p.chainId==="solana").forEach(p => { if(p.pairAddress) seen.set(p.pairAddress, p); });
  } catch {}
  const now = Date.now();
  const fresh = [...seen.values()].filter(p => now - (p.pairCreatedAt||0) < 6*3600*1000);
  fresh.sort((a,b) => (b.pairCreatedAt||0) - (a.pairCreatedAt||0));
  return fresh;
}

async function fetchChartData(pairAddress) {
  try {
    const d = await safeGet(`${DEX_API}/latest/dex/pairs/solana/${pairAddress}`);
    const pair = d.pairs?.[0] || d.pair || {};
    const price  = parseFloat(pair.priceUsd || 0);
    const chg5m  = pair.priceChange?.m5  || 0;
    const chg1h  = pair.priceChange?.h1  || 0;
    const chg6h  = pair.priceChange?.h6  || 0;
    const chg24h = pair.priceChange?.h24 || 0;
    if (!price) return [];
    const p24 = price / (1 + chg24h/100);
    const p6  = price / (1 + chg6h/100);
    const p1  = price / (1 + chg1h/100);
    const p5m = price / (1 + chg5m/100);
    const now = Date.now();
    return [
      { t: now - 24*3600*1000, p: p24 },
      { t: now - 6*3600*1000,  p: p6  },
      { t: now - 3600*1000,    p: p1  },
      { t: now - 5*60*1000,    p: p5m },
      { t: now,                p: price },
    ].filter(x => x.p > 0);
  } catch { return []; }
}

async function getMintInfo(mint) {
  const r = await heliusRpc("getAccountInfo", [mint, { encoding:"jsonParsed" }]);
  try {
    const info = r?.result?.value?.data?.parsed?.info || {};
    return { mintAuthority: info.mintAuthority||null, freezeAuthority: info.freezeAuthority||null, supply: info.supply||"0" };
  } catch { return {}; }
}

async function getHolderConc(mint) {
  const r = await heliusRpc("getTokenLargestAccounts", [mint]);
  const holders = r?.result?.value || [];
  if (!holders.length) return 0;
  const total = holders.reduce((s,h) => s + parseFloat(h.uiAmount||0), 0);
  if (!total) return 0;
  return Math.round(holders.slice(0,5).reduce((s,h) => s + parseFloat(h.uiAmount||0), 0) / total * 100);
}

function calcScores(pair, mintInfo, holderConc) {
  const tech = {
    price:   parseFloat(pair.priceUsd||0),
    liq:     pair.liquidity?.usd||0,
    vol1h:   pair.volume?.h1||0,
    vol24h:  pair.volume?.h24||0,
    chg5m:   pair.priceChange?.m5||0,
    chg1h:   pair.priceChange?.h1||0,
    chg24h:  pair.priceChange?.h24||0,
    buys1h:  pair.txns?.h1?.buys||0,
    sells1h: pair.txns?.h1?.sells||0,
    buys5m:  pair.txns?.m5?.buys||0,
    sells5m: pair.txns?.m5?.sells||0,
    mcap:    pair.marketCap||0,
  };
  tech.vlr   = tech.liq > 0 ? +(tech.vol24h/tech.liq).toFixed(2) : 0;
  tech.bsr1h = tech.sells1h > 0 ? +(tech.buys1h/tech.sells1h).toFixed(2) : 99;

  let gem = 0; const reasons = []; const warnings = [];
  if (tech.vlr>=10)       { gem+=3; reasons.push(`Vol/Liq ${tech.vlr}x 🔥`); }
  else if (tech.vlr>=5)   { gem+=2; reasons.push(`Vol/Liq ${tech.vlr}x`); }
  else if (tech.vlr>=2)   { gem+=1; reasons.push(`Vol/Liq ${tech.vlr}x`); }
  else                     { warnings.push(`Weak vol/liq ${tech.vlr}x`); }
  if (tech.chg5m>5 && tech.chg1h>15)     { gem+=3; reasons.push(`+${tech.chg5m}% 5m / +${tech.chg1h}% 1h 🚀`); }
  else if (tech.chg5m>2 && tech.chg1h>5) { gem+=2; reasons.push(`+${tech.chg5m}% 5m / +${tech.chg1h}% 1h`); }
  else if (tech.chg1h>5)                  { gem+=1; reasons.push(`+${tech.chg1h}% 1h`); }
  else if (tech.chg1h<-15)                { gem-=1; warnings.push(`Dumping ${tech.chg1h}% 1h`); }
  if (tech.bsr1h>=4)      { gem+=2; reasons.push(`${tech.bsr1h}x more buyers`); }
  else if (tech.bsr1h>=2) { gem+=1; reasons.push(`${tech.bsr1h}x buy pressure`); }
  else if (tech.bsr1h<0.8){ gem-=1; warnings.push(`Sellers dominating`); }
  if (tech.buys1h>=100)   { gem+=2; reasons.push(`${tech.buys1h} buys/hr 🔥`); }
  else if (tech.buys1h>=20){ gem+=1; reasons.push(`${tech.buys1h} buys/hr`); }
  else                     { warnings.push(`Only ${tech.buys1h} buys/hr`); }

  let rug = 0; const rugFlags = []; const rugSafe = [];
  if (mintInfo?.mintAuthority)   { rug+=2; rugFlags.push("Mint NOT renounced ⚠️"); }
  else                           { rugSafe.push("Mint renounced ✓"); }
  if (mintInfo?.freezeAuthority) { rug+=2; rugFlags.push("Freeze auth ACTIVE ⚠️"); }
  else                           { rugSafe.push("Freeze renounced ✓"); }
  if (tech.liq<5000)       { rug+=2; rugFlags.push(`Liq only ${fmtUsd(tech.liq)}`); }
  else if (tech.liq<20000) { rug+=1; rugFlags.push(`Low liq ${fmtUsd(tech.liq)}`); }
  else                      { rugSafe.push(`Good liq ${fmtUsd(tech.liq)}`); }
  if (holderConc>80)       { rug+=3; rugFlags.push(`Top 5 hold ${holderConc}% 🚨`); }
  else if (holderConc>50)  { rug+=2; rugFlags.push(`Top 5 hold ${holderConc}%`); }
  else if (holderConc>0)   { rugSafe.push(`Concentration ${holderConc}% OK`); }
  const ageMin = pair.pairCreatedAt ? Math.floor((Date.now()-pair.pairCreatedAt)/60000) : 0;
  if (ageMin<5)    { rug+=1; rugFlags.push(`Only ${ageMin}m old`); }
  else if (ageMin>30) { rugSafe.push(`Survived ${ageMin}m`); }

  return { tech, gemScore: Math.max(0,Math.min(10,gem)), rugScore: Math.min(10,rug), reasons, warnings, rugFlags, rugSafe };
}

async function claudeVerify(coin) {
  const prompt = `You are an expert Solana memecoin analyst. Analyze this token and give a trading verdict.

Token: ${coin.name} (${coin.symbol})
Age: ${coin.age}
Price: $${coin.tech?.price?.toFixed(8)}
Market Cap: ${fmtUsd(coin.tech?.mcap)}
Liquidity: ${fmtUsd(coin.tech?.liq)}
Volume 1h: ${fmtUsd(coin.tech?.vol1h)}
Price Change 5m/1h/24h: ${coin.tech?.chg5m}% / ${coin.tech?.chg1h}% / ${coin.tech?.chg24h}%
Buys 1h: ${coin.tech?.buys1h} | Sells 1h: ${coin.tech?.sells1h} | B/S: ${coin.tech?.bsr1h}
Vol/Liq: ${coin.tech?.vlr}x | Gem: ${coin.gemScore}/10 | Rug: ${coin.rugScore}/10
Rug flags: ${coin.rugFlags?.join(", ")||"none"}
Safety: ${coin.rugSafe?.join(", ")||"none"}

Respond ONLY in this exact JSON (no markdown):
{
  "verdict": "STRONG BUY" | "BUY" | "WATCH" | "AVOID" | "RUG",
  "confidence": 1-100,
  "summary": "2-3 sentence analysis",
  "entryPrice": "suggested entry price or range",
  "targetPrice": "realistic price target",
  "stopLoss": "stop loss price",
  "topRisk": "biggest single risk",
  "topOpportunity": "biggest opportunity"
}`;
  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body: JSON.stringify({ model:"claude-sonnet-4-20250514", max_tokens:1000, messages:[{role:"user",content:prompt}] }),
    });
    const data = await response.json();
    const text = data.content?.map(c=>c.text||"").join("")||"";
    return JSON.parse(text.replace(/```json|```/g,"").trim());
  } catch {
    return { verdict:"WATCH", confidence:50, summary:"Analysis unavailable.", entryPrice:"—", targetPrice:"—", stopLoss:"—", topRisk:"Unknown", topOpportunity:"Unknown" };
  }
}

// ── MINI CHART (shown inline in rows) ──────────────────────
function MiniChart({ data, width=60, height=24 }) {
  if (!data || data.length < 2) return <div style={{ width, height }}/>;
  const prices = data.map(d=>d.p);
  const min = Math.min(...prices), max = Math.max(...prices), range = max-min||1;
  const pad = 2, w = width-pad*2, h = height-pad*2;
  const pts = data.map((d,i) => `${pad+(i/(data.length-1))*w},${pad+h-((d.p-min)/range)*h}`).join(" ");
  const isUp = prices[prices.length-1] >= prices[0];
  return (
    <svg width={width} height={height} style={{ display:"block" }}>
      <polyline points={pts} fill="none" stroke={isUp?"#00ff88":"#ff4466"} strokeWidth={1.5} strokeLinejoin="round"/>
    </svg>
  );
}

// ── FULL CHART (in detail panel) ───────────────────────────
function FullChart({ chartData, coin }) {
  const [liveData, setLiveData] = useState(chartData||[]);
  const [loading, setLoading]   = useState(false);

  useEffect(() => {
    if (!coin?.pairAddress) return;
    setLoading(true);
    fetchChartData(coin.pairAddress).then(d => { if(d.length) setLiveData(d); setLoading(false); });
    const iv = setInterval(() => {
      fetchChartData(coin.pairAddress).then(d => { if(d.length) setLiveData(d); });
    }, 30000);
    return () => clearInterval(iv);
  }, [coin?.pairAddress]);

  if (!liveData.length) return (
    <div style={{ height:110, display:"flex", alignItems:"center", justifyContent:"center", color:"#2a4060", fontSize:12 }}>
      {loading ? "Loading chart..." : "No chart data"}
    </div>
  );

  const prices = liveData.map(d=>d.p);
  const min = Math.min(...prices), max = Math.max(...prices), range = max-min||1;
  const W=372, H=110, pad=28;
  const w=W-pad*2, h=H-pad*2;
  const pts = liveData.map((d,i) => {
    const x = pad+(i/(liveData.length-1))*w;
    const y = pad+h-((d.p-min)/range)*h;
    return `${x},${y}`;
  }).join(" ");
  const lastPt = pts.split(" ").pop().split(",");
  const isUp = prices[prices.length-1] >= prices[0];
  const lc = isUp?"#00ff88":"#ff4466";
  const pctChg = ((prices[prices.length-1]-prices[0])/prices[0]*100).toFixed(2);
  const labels = ["24h","6h","1h","5m","Now"];

  return (
    <div style={{ background:"#060e18", borderRadius:6, padding:"6px 0 2px" }}>
      <div style={{ display:"flex", justifyContent:"space-between", padding:"0 8px 4px" }}>
        <span style={{ color:"#446688", fontSize:10 }}>PRICE CHART · refreshes 30s</span>
        <span style={{ color: isUp?"#00ff88":"#ff4466", fontWeight:"bold", fontSize:11 }}>{isUp?"+":""}{pctChg}%</span>
      </div>
      <svg width={W} height={H}>
        {[0,0.5,1].map((r,i) => {
          const y = pad+h-r*h;
          const p = min+r*range;
          const label = p < 0.000001 ? p.toExponential(1) : p < 0.001 ? p.toFixed(7) : p.toFixed(5);
          return (
            <g key={i}>
              <line x1={pad} y1={y} x2={pad+w} y2={y} stroke="#1a2a3a" strokeWidth={0.5}/>
              <text x={pad-3} y={y+3} textAnchor="end" fill="#2a4a6a" fontSize={7}>${label}</text>
            </g>
          );
        })}
        <polygon points={`${pad},${pad+h} ${pts} ${pad+w},${pad+h}`} fill={isUp?"#00ff8818":"#ff446618"}/>
        <polyline points={pts} fill="none" stroke={lc} strokeWidth={2} strokeLinejoin="round"/>
        {liveData.map((d,i) => {
          const x = pad+(i/(liveData.length-1))*w;
          const y = pad+h-((d.p-min)/range)*h;
          return <circle key={i} cx={x} cy={y} r={i===liveData.length-1?3.5:2} fill={lc} opacity={i===liveData.length-1?1:0.5}/>;
        })}
        {liveData.map((d,i) => {
          const x = pad+(i/(liveData.length-1))*w;
          return <text key={i} x={x} y={H-2} textAnchor="middle" fill="#2a4a6a" fontSize={8}>{labels[i]}</text>;
        })}
        <circle cx={lastPt[0]} cy={lastPt[1]} r={4} fill={lc} opacity={0.8}/>
      </svg>
    </div>
  );
}

// ── ADDRESS ROW WITH COPY ───────────────────────────────────
function AddressRow({ label, address }) {
  const [copied, setCopied] = useState(false);
  return (
    <div style={{ marginBottom:8 }}>
      <div style={{ color:"#2a5a7a", fontSize:10, marginBottom:3 }}>{label}</div>
      <div style={{ display:"flex", alignItems:"center", gap:6, background:"#060e18", borderRadius:4, padding:"5px 8px" }}>
        <span style={{ color:"#4488aa", fontSize:10, flex:1, wordBreak:"break-all", fontFamily:"monospace", letterSpacing:0.5 }}>{address}</span>
        <button
          onClick={() => { navigator.clipboard.writeText(address).catch(()=>{}); setCopied(true); setTimeout(()=>setCopied(false),1500); }}
          style={{ background: copied?"#1a4a20":"#0a2040", border:`1px solid ${copied?"#2a8a40":"#1a4a80"}`, color: copied?"#44ff88":"#4499cc", padding:"3px 8px", borderRadius:3, cursor:"pointer", fontSize:10, whiteSpace:"nowrap" }}
        >{copied?"✓ Copied":"Copy"}</button>
      </div>
    </div>
  );
}

// ── PHANTOM / JUPITER BUTTONS ──────────────────────────────
function PhantomButton({ tokenAddress }) {
  return (
    <div style={{ display:"flex", gap:6, marginTop:6, marginBottom:10 }}>
      <button onClick={() => window.open(`https://phantom.app/ul/browse/https://jup.ag/swap/SOL-${tokenAddress}`, "_blank")} style={{ flex:1, background:"linear-gradient(135deg,#ab9ff2,#7c5cbf)", border:"none", color:"white", padding:"9px 0", borderRadius:6, cursor:"pointer", fontWeight:"bold", fontSize:12 }}>
        👻 Buy on Phantom
      </button>
      <button onClick={() => window.open(`https://jup.ag/swap/SOL-${tokenAddress}`, "_blank")} style={{ flex:1, background:"linear-gradient(135deg,#16a34a,#0d7a30)", border:"none", color:"white", padding:"9px 0", borderRadius:6, cursor:"pointer", fontWeight:"bold", fontSize:12 }}>
        ⚡ Swap on Jupiter
      </button>
    </div>
  );
}

// ── MAIN APP ───────────────────────────────────────────────
export default function App() {
  const [coins, setCoins]         = useState([]);
  const [watchlist, setWatchlist] = useState(() => {
    try { return JSON.parse(localStorage.getItem("sol_watchlist")||"[]"); } catch { return []; }
  });
  const [scanning, setScanning]   = useState(false);
  const [countdown, setCountdown] = useState(60);
  const [scanCount, setScanCount] = useState(0);
  const [lastScan, setLastScan]   = useState(null);
  const [filter, setFilter]       = useState("ALL");
  const [sortBy, setSortBy]       = useState("PROMISE");
  const [selected, setSelected]   = useState(null);
  const [activeTab, setActiveTab] = useState("scanner");
  const [log, setLog]             = useState([]);
  const [chartData, setChartData] = useState({});
  const seenRef  = useRef(new Set());
  const timerRef = useRef(null);
  const countRef = useRef(null);

  const addLog = (msg, type="info") =>
    setLog(prev => [{msg,type,time:new Date().toLocaleTimeString()},...prev].slice(0,50));

  useEffect(() => {
    try { localStorage.setItem("sol_watchlist", JSON.stringify(watchlist)); } catch {}
  }, [watchlist]);

  const toggleWatchlist = (coin) =>
    setWatchlist(prev => prev.find(c=>c.id===coin.id) ? prev.filter(c=>c.id!==coin.id) : [...prev, coin]);
  const isWatched = (id) => watchlist.some(c=>c.id===id);

  const runScan = useCallback(async () => {
    if (scanning) return;
    setScanning(true); setCountdown(60);
    addLog("🔍 Scanning for new Solana pairs...", "info");
    try {
      const pairs = await fetchAllPairs();
      addLog(`📦 ${pairs.length} fresh pairs found`, "success");
      const newPairs = pairs.filter(p => !seenRef.current.has(p.pairAddress));
      addLog(`✨ ${newPairs.length} new unseen pairs`, "info");
      const results = [];
      for (const pair of newPairs.slice(0,20)) {
        const token = pair.baseToken||{};
        const mint  = token.address||"";
        if (!mint) continue;
        addLog(`🔎 Analyzing ${token.symbol||"?"}...`, "info");
        const [mintInfo, holderConc] = await Promise.all([getMintInfo(mint), getHolderConc(mint)]);
        const scores = calcScores(pair, mintInfo, holderConc);
        let claude = null;
        if (scores.gemScore>=4 && scores.rugScore<=6) {
          addLog(`🤖 Claude verifying ${token.symbol}...`, "ai");
          claude = await claudeVerify({ name:token.name||"Unknown", symbol:token.symbol||"?", age:ageString(pair.pairCreatedAt), ...scores });
          addLog(`✅ Claude: ${claude.verdict} (${claude.confidence}%)`, "success");
        }
        const cData = await fetchChartData(pair.pairAddress);
        if (cData.length) setChartData(prev => ({...prev, [pair.pairAddress]: cData}));
        const coin = {
          id: pair.pairAddress, name: token.name||"Unknown", symbol: token.symbol||"?",
          address: mint, pairAddress: pair.pairAddress, createdAt: pair.pairCreatedAt||0,
          age: ageString(pair.pairCreatedAt),
          dexUrl: pair.url||`https://dexscreener.com/solana/${pair.pairAddress}`,
          solscanUrl: `https://solscan.io/token/${mint}`,
          ...scores, mintInfo, holderConc, claude, scannedAt: Date.now(),
        };
        seenRef.current.add(pair.pairAddress);
        results.push(coin);
      }
      if (seenRef.current.size > 1000) seenRef.current = new Set([...seenRef.current].slice(-800));
      setCoins(prev => {
        const map = new Map(prev.map(c=>[c.id,c]));
        results.forEach(c => map.set(c.id,c));
        return [...map.values()].sort((a,b)=>b.createdAt-a.createdAt).slice(0,200);
      });
      setScanCount(n=>n+1); setLastScan(new Date().toLocaleTimeString());
      addLog(`✅ Done — ${results.length} coins processed`, "success");
    } catch(e) { addLog(`❌ ${e.message}`, "error"); }
    setScanning(false);
  }, [scanning]);

  useEffect(() => { runScan(); }, []);
  useEffect(() => { timerRef.current = setInterval(runScan, SCAN_INTERVAL); return ()=>clearInterval(timerRef.current); }, [runScan]);
  useEffect(() => { countRef.current = setInterval(()=>setCountdown(n=>Math.max(0,n-1)),1000); return ()=>clearInterval(countRef.current); }, []);
  useEffect(() => { if(scanning) setCountdown(60); }, [scanning]);

  const counts = {
    total:    coins.length,
    strong:   coins.filter(c=>c.claude?.verdict==="STRONG BUY").length,
    buy:      coins.filter(c=>c.claude?.verdict==="BUY").length,
    watch:    coins.filter(c=>c.claude?.verdict==="WATCH").length,
    avoid:    coins.filter(c=>["AVOID","RUG"].includes(c.claude?.verdict)).length,
    gem5:     coins.filter(c=>c.gemScore>=5).length,
    safe:     coins.filter(c=>c.rugScore<=3).length,
    noai:     coins.filter(c=>!c.claude).length,
  };

  const sourceList = activeTab==="watchlist" ? watchlist : coins;
  const filtered = sourceList
    .filter(c => {
      if (filter==="STRONG BUY") return c.claude?.verdict==="STRONG BUY";
      if (filter==="BUY")        return c.claude?.verdict==="BUY";
      if (filter==="WATCH")      return c.claude?.verdict==="WATCH";
      if (filter==="AVOID")      return ["AVOID","RUG"].includes(c.claude?.verdict);
      if (filter==="GEM5")       return c.gemScore>=5;
      if (filter==="SAFE")       return c.rugScore<=3;
      return true;
    })
    .sort((a,b) => {
      if (sortBy==="PROMISE") return ((b.gemScore||0)*2-(b.rugScore||0)+(b.claude?.confidence||0)/10)-((a.gemScore||0)*2-(a.rugScore||0)+(a.claude?.confidence||0)/10);
      if (sortBy==="NEWEST")  return b.createdAt-a.createdAt;
      if (sortBy==="VOLUME")  return (b.tech?.vol1h||0)-(a.tech?.vol1h||0);
      if (sortBy==="GEM")     return b.gemScore-a.gemScore;
      return 0;
    });

  const vc = v => ({"STRONG BUY":"#00ff88","BUY":"#88ffaa","WATCH":"#ffcc00","AVOID":"#ff8844","RUG":"#ff2244"}[v]||"#888");
  const gc = s => s>=8?"#00ff88":s>=6?"#88ff44":s>=4?"#ffcc00":s>=2?"#ff8844":"#ff4444";
  const rc = s => s<=2?"#00ff88":s<=4?"#88ff44":s<=6?"#ffcc00":"#ff4444";

  const Badge = ({label, val, color, f}) => (
    <button onClick={() => { setFilter(f); setActiveTab("scanner"); }} style={{
      background: filter===f&&activeTab==="scanner"?"#0a2040":"#080c14",
      border:`1px solid ${filter===f&&activeTab==="scanner"?color+"99":"#1a2a3a"}`,
      borderRadius:6, padding:"5px 10px", cursor:"pointer", minWidth:65,
      display:"flex", flexDirection:"column", alignItems:"center",
    }}>
      <span style={{ color, fontSize:17, fontWeight:"bold", lineHeight:1 }}>{val}</span>
      <span style={{ color:"#446688", fontSize:9, marginTop:2 }}>{label}</span>
    </button>
  );

  return (
    <div style={{ minHeight:"100vh", background:"#080c14", color:"#c8d8e8", fontFamily:"'Courier New',monospace", fontSize:13 }}>

      {/* TOP BAR */}
      <div style={{ background:"linear-gradient(90deg,#0a1628,#0d1f3c)", borderBottom:"1px solid #1a3a5c", padding:"9px 16px", display:"flex", alignItems:"center", justifyContent:"space-between", flexWrap:"wrap", gap:8 }}>
        <div style={{ display:"flex", alignItems:"center", gap:10 }}>
          <span style={{ fontSize:18 }}>🚀</span>
          <span style={{ color:"#00aaff", fontWeight:"bold", fontSize:14, letterSpacing:2 }}>SOLANA MEMECOIN SCANNER</span>
          <span style={{ background:"#0a2040", border:"1px solid #1a4a7c", padding:"2px 7px", borderRadius:4, color:"#4488cc", fontSize:10 }}>v4 · Claude AI</span>
        </div>
        <div style={{ display:"flex", alignItems:"center", gap:10 }}>
          <span style={{ color:"#446688", fontSize:11 }}>Scan #{scanCount} · {lastScan||"—"}</span>
          <div style={{ display:"flex", alignItems:"center", gap:5, background:scanning?"#001a0a":"#0a1628", border:`1px solid ${scanning?"#00ff44":"#1a3a5c"}`, padding:"3px 10px", borderRadius:4 }}>
            <div style={{ width:7, height:7, borderRadius:"50%", background:scanning?"#00ff44":"#334", boxShadow:scanning?"0 0 8px #00ff44":"none", animation:scanning?"pulse 1s infinite":"none" }}/>
            <span style={{ color:scanning?"#00ff88":"#446688", fontSize:11 }}>{scanning?`SCANNING...`:`Next in ${countdown}s`}</span>
          </div>
          <button onClick={runScan} disabled={scanning} style={{ background:scanning?"#111":"#0a2a50", border:"1px solid #1a5a90", color:scanning?"#446":"#00aaff", padding:"4px 12px", borderRadius:4, cursor:scanning?"not-allowed":"pointer", fontSize:12 }}>⟳ Scan Now</button>
        </div>
      </div>

      {/* STAT BADGES — clickable */}
      <div style={{ background:"#08101c", borderBottom:"1px solid #162030", padding:"7px 14px", display:"flex", gap:7, flexWrap:"wrap", alignItems:"center" }}>
        <Badge label="Total"     val={counts.total}  color="#4488aa" f="ALL"/>
        <Badge label="Strong Buy"val={counts.strong} color="#00ff88" f="STRONG BUY"/>
        <Badge label="Buy"       val={counts.buy}    color="#88ff44" f="BUY"/>
        <Badge label="Watch"     val={counts.watch}  color="#ffcc00" f="WATCH"/>
        <Badge label="Avoid/Rug" val={counts.avoid}  color="#ff4444" f="AVOID"/>
        <Badge label="Gem 5+"    val={counts.gem5}   color="#44ccff" f="GEM5"/>
        <Badge label="Safe"      val={counts.safe}   color="#44ffaa" f="SAFE"/>
        <div style={{ flex:1 }}/>
        <button onClick={()=>setActiveTab("scanner")} style={{ background:activeTab==="scanner"?"#0a2040":"transparent", border:`1px solid ${activeTab==="scanner"?"#1a5a90":"#1a2a3a"}`, color:activeTab==="scanner"?"#00aaff":"#446688", padding:"5px 14px", borderRadius:6, cursor:"pointer", fontSize:12 }}>
          📡 Scanner
        </button>
        <button onClick={()=>setActiveTab("watchlist")} style={{ background:activeTab==="watchlist"?"#1a1a08":"transparent", border:`1px solid ${activeTab==="watchlist"?"#aaa020":"#1a2a3a"}`, color:activeTab==="watchlist"?"#ffcc00":"#446688", padding:"5px 14px", borderRadius:6, cursor:"pointer", fontSize:12 }}>
          ⭐ Watchlist ({watchlist.length})
        </button>
      </div>

      <div style={{ display:"flex", height:"calc(100vh - 112px)" }}>

        {/* COIN LIST */}
        <div style={{ flex:1, display:"flex", flexDirection:"column", overflow:"hidden" }}>
          <div style={{ background:"#0a1220", borderBottom:"1px solid #162030", padding:"5px 12px", display:"flex", gap:6, alignItems:"center" }}>
            <span style={{ color:"#446688", fontSize:11 }}>Sort:</span>
            {["PROMISE","NEWEST","VOLUME","GEM"].map(s => (
              <button key={s} onClick={()=>setSortBy(s)} style={{ background:sortBy===s?"#1a2a10":"transparent", border:`1px solid ${sortBy===s?"#2a5a10":"#1a2a3a"}`, color:sortBy===s?"#88ff44":"#446688", padding:"3px 9px", borderRadius:3, cursor:"pointer", fontSize:11 }}>{s}</button>
            ))}
            <span style={{ color:"#446688", fontSize:11, marginLeft:"auto" }}>{filtered.length} coins</span>
          </div>

          <div style={{ display:"grid", gridTemplateColumns:"1fr 50px 56px 56px 56px 70px 82px 62px 30px", padding:"5px 12px", background:"#08101c", borderBottom:"1px solid #162030", color:"#2a4a6a", fontSize:10 }}>
            <span>TOKEN</span><span>AGE</span><span>💎 GEM</span><span>💀 RUG</span><span>1H %</span><span>VOL 1H</span><span>VERDICT</span><span>CONF</span><span>★</span>
          </div>

          <div style={{ flex:1, overflowY:"auto" }}>
            {filtered.length===0 ? (
              <div style={{ padding:32, textAlign:"center", color:"#334" }}>
                {scanning?"Scanning...":activeTab==="watchlist"?"No coins in watchlist — click ★ on any coin":"No coins match filter"}
              </div>
            ) : filtered.map(coin => (
              <div
                key={coin.id}
                onClick={()=>setSelected(selected?.id===coin.id?null:coin)}
                style={{ display:"grid", gridTemplateColumns:"1fr 50px 56px 56px 56px 70px 82px 62px 30px", padding:"7px 12px", borderBottom:"1px solid #0e1a28", cursor:"pointer", background:selected?.id===coin.id?"#0a1e34":"transparent", transition:"background 0.1s" }}
                onMouseEnter={e=>{if(selected?.id!==coin.id)e.currentTarget.style.background="#0a1620";}}
                onMouseLeave={e=>{if(selected?.id!==coin.id)e.currentTarget.style.background="transparent";}}
              >
                <div style={{ display:"flex", alignItems:"center", gap:5 }}>
                  <span style={{ color:"#aaccee", fontWeight:"bold" }}>{coin.symbol}</span>
                  <span style={{ color:"#446688", fontSize:10 }}>{coin.name.length>13?coin.name.slice(0,13)+"…":coin.name}</span>
                  {chartData[coin.pairAddress] && <MiniChart data={chartData[coin.pairAddress]} width={56} height={22}/>}
                </div>
                <span style={{ color:"#4488aa" }}>{coin.age}</span>
                <span style={{ color:gc(coin.gemScore), fontWeight:"bold" }}>{coin.gemScore}/10</span>
                <span style={{ color:rc(coin.rugScore) }}>{coin.rugScore}/10</span>
                <span style={{ color:pctColor(coin.tech?.chg1h) }}>{coin.tech?.chg1h>0?"+":""}{coin.tech?.chg1h?.toFixed(1)}%</span>
                <span style={{ color:"#448888" }}>{fmtUsd(coin.tech?.vol1h)}</span>
                <span style={{ color:vc(coin.claude?.verdict), fontSize:10, fontWeight:"bold" }}>{coin.claude?.verdict||"—"}</span>
                <span style={{ color:"#446688" }}>{coin.claude?.confidence?`${coin.claude.confidence}%`:"—"}</span>
                <button onClick={e=>{e.stopPropagation();toggleWatchlist(coin);}} style={{ background:"none", border:"none", cursor:"pointer", fontSize:14, color:isWatched(coin.id)?"#ffcc00":"#2a4060", padding:0 }} title={isWatched(coin.id)?"Remove from watchlist":"Add to watchlist"}>★</button>
              </div>
            ))}
          </div>
        </div>

        {/* DETAIL / LOG PANEL */}
        <div style={{ width:410, borderLeft:"1px solid #162030", display:"flex", flexDirection:"column", overflow:"hidden", background:"#08101c" }}>
          {selected ? (
            <DetailPanel coin={selected} chartData={chartData[selected.pairAddress]} onClose={()=>setSelected(null)} vc={vc} gc={gc} rc={rc} isWatched={isWatched(selected.id)} onToggleWatch={()=>toggleWatchlist(selected)}/>
          ) : (
            <LogPanel log={log} counts={counts} watchlistCount={watchlist.length} onFilterClick={f=>{setFilter(f);setActiveTab("scanner");}}/>
          )}
        </div>
      </div>

      <style>{`@keyframes pulse{0%,100%{opacity:1}50%{opacity:0.3}}::-webkit-scrollbar{width:5px}::-webkit-scrollbar-track{background:#08101c}::-webkit-scrollbar-thumb{background:#1a3a5c;border-radius:3px}`}</style>
    </div>
  );
}

// ── DETAIL PANEL ───────────────────────────────────────────
function DetailPanel({ coin, chartData, onClose, vc, gc, rc, isWatched, onToggleWatch }) {
  const { tech, claude } = coin;
  const Row = ({label,val,color}) => (
    <div style={{ display:"flex", justifyContent:"space-between", padding:"4px 0", borderBottom:"1px solid #0e1a28" }}>
      <span style={{ color:"#446688" }}>{label}</span>
      <span style={{ color:color||"#aaccee" }}>{val}</span>
    </div>
  );
  return (
    <div style={{ display:"flex", flexDirection:"column", height:"100%", overflowY:"auto" }}>
      <div style={{ padding:"10px 14px", borderBottom:"1px solid #162030", background:"#0a1628", display:"flex", justifyContent:"space-between", alignItems:"center", position:"sticky", top:0, zIndex:10 }}>
        <div>
          <span style={{ color:"#00aaff", fontWeight:"bold", fontSize:15 }}>{coin.symbol}</span>
          <span style={{ color:"#4488aa", marginLeft:8, fontSize:12 }}>{coin.name}</span>
        </div>
        <div style={{ display:"flex", gap:8 }}>
          <button onClick={onToggleWatch} style={{ background:"none", border:`1px solid ${isWatched?"#ffcc00":"#2a4060"}`, borderRadius:4, color:isWatched?"#ffcc00":"#446688", padding:"3px 10px", cursor:"pointer", fontSize:11 }}>
            {isWatched?"★ Watching":"☆ Watch"}
          </button>
          <button onClick={onClose} style={{ background:"none", border:"none", color:"#446688", cursor:"pointer", fontSize:16 }}>✕</button>
        </div>
      </div>

      <div style={{ padding:"10px 14px" }}>

        {/* CHART */}
        <FullChart chartData={chartData} coin={coin}/>

        {/* PHANTOM + JUPITER */}
        <PhantomButton tokenAddress={coin.address}/>

        {/* FULL ADDRESSES */}
        <AddressRow label="CONTRACT ADDRESS (CA)" address={coin.address}/>
        <AddressRow label="PAIR ADDRESS" address={coin.pairAddress}/>

        {/* CLAUDE VERDICT */}
        {claude && (
          <div style={{ background:"#0a1e10", border:`1px solid ${vc(claude.verdict)}33`, borderRadius:6, padding:12, marginBottom:10 }}>
            <div style={{ display:"flex", justifyContent:"space-between", marginBottom:5 }}>
              <span style={{ color:"#446688", fontSize:11 }}>🤖 CLAUDE AI VERDICT</span>
              <span style={{ color:"#446688", fontSize:11 }}>{claude.confidence}% confidence</span>
            </div>
            <div style={{ color:vc(claude.verdict), fontWeight:"bold", fontSize:16, marginBottom:6 }}>{claude.verdict}</div>
            <p style={{ color:"#8aacc0", fontSize:12, margin:"0 0 10px", lineHeight:1.5 }}>{claude.summary}</p>
            <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr 1fr", gap:5, marginBottom:8 }}>
              {[{label:"Entry",val:claude.entryPrice,color:"#4488ff"},{label:"Target 🎯",val:claude.targetPrice,color:"#00ff88"},{label:"Stop Loss 🛑",val:claude.stopLoss,color:"#ff4444"}].map(x=>(
                <div key={x.label} style={{ background:"#060e18", borderRadius:4, padding:"6px 8px", textAlign:"center" }}>
                  <div style={{ color:"#446688", fontSize:9, marginBottom:2 }}>{x.label}</div>
                  <div style={{ color:x.color, fontSize:11, fontWeight:"bold" }}>{x.val||"—"}</div>
                </div>
              ))}
            </div>
            <div style={{ display:"flex", gap:6, fontSize:11 }}>
              <div style={{ flex:1, background:"#0a1608", padding:"6px 8px", borderRadius:4 }}>
                <div style={{ color:"#446688", marginBottom:2 }}>Opportunity</div>
                <div style={{ color:"#88cc88" }}>{claude.topOpportunity}</div>
              </div>
              <div style={{ flex:1, background:"#160a08", padding:"6px 8px", borderRadius:4 }}>
                <div style={{ color:"#446688", marginBottom:2 }}>Top Risk</div>
                <div style={{ color:"#cc8888" }}>{claude.topRisk}</div>
              </div>
            </div>
          </div>
        )}

        {/* SCORES */}
        <div style={{ display:"flex", gap:8, marginBottom:10 }}>
          {[{label:"💎 GEM",score:coin.gemScore,cf:gc},{label:"💀 RUG",score:coin.rugScore,cf:rc}].map(({label,score,cf})=>(
            <div key={label} style={{ flex:1, background:"#0a1628", border:"1px solid #1a3a5c", borderRadius:6, padding:"8px 10px", textAlign:"center" }}>
              <div style={{ color:"#446688", fontSize:10, marginBottom:4 }}>{label} SCORE</div>
              <div style={{ color:cf(score), fontSize:22, fontWeight:"bold" }}>{score}<span style={{ fontSize:12, color:"#446688" }}>/10</span></div>
              <div style={{ display:"flex", gap:1, justifyContent:"center", marginTop:4 }}>
                {Array.from({length:10},(_,i)=><div key={i} style={{ width:13, height:4, borderRadius:2, background:i<score?cf(score):"#1a2a3a" }}/>)}
              </div>
            </div>
          ))}
        </div>

        <div style={{ color:"#2a5a7a", fontSize:11, marginBottom:4 }}>PRICE</div>
        <Row label="Price"      val={`$${tech?.price<0.001?tech?.price?.toExponential(4):tech?.price?.toFixed(8)}`}/>
        <Row label="Market Cap" val={fmtUsd(tech?.mcap)}/>
        <Row label="Liquidity"  val={fmtUsd(tech?.liq)} color={tech?.liq>20000?"#88cc88":"#cc8844"}/>
        <Row label="Age"        val={coin.age} color="#4488aa"/>

        <div style={{ color:"#2a5a7a", fontSize:11, margin:"8px 0 4px" }}>PRICE CHANGES</div>
        <Row label="5 min"    val={`${tech?.chg5m>0?"+":""}${tech?.chg5m?.toFixed(2)}%`}  color={pctColor(tech?.chg5m)}/>
        <Row label="1 hour"   val={`${tech?.chg1h>0?"+":""}${tech?.chg1h?.toFixed(2)}%`}  color={pctColor(tech?.chg1h)}/>
        <Row label="24 hours" val={`${tech?.chg24h>0?"+":""}${tech?.chg24h?.toFixed(2)}%`} color={pctColor(tech?.chg24h)}/>

        <div style={{ color:"#2a5a7a", fontSize:11, margin:"8px 0 4px" }}>ACTIVITY</div>
        <Row label="Volume 1h"   val={fmtUsd(tech?.vol1h)}/>
        <Row label="Volume 24h"  val={fmtUsd(tech?.vol24h)}/>
        <Row label="Vol/Liq"     val={`${tech?.vlr}x`}     color={tech?.vlr>=5?"#88cc44":"#aaa"}/>
        <Row label="Buys 1h"     val={tech?.buys1h}         color="#88cc88"/>
        <Row label="Sells 1h"    val={tech?.sells1h}        color="#cc8888"/>
        <Row label="B/S ratio"   val={tech?.bsr1h}          color={tech?.bsr1h>=2?"#88cc88":"#cc8888"}/>
        <Row label="Holder conc" val={`Top 5: ${coin.holderConc}%`} color={coin.holderConc>60?"#cc4444":"#88cc88"}/>

        {coin.rugSafe?.length>0&&<><div style={{marginTop:8,marginBottom:4,color:"#2a5a7a",fontSize:11}}>SAFETY ✓</div>{coin.rugSafe.map((s,i)=><div key={i} style={{color:"#44aa66",fontSize:11,padding:"2px 0"}}>✓ {s}</div>)}</>}
        {coin.rugFlags?.length>0&&<><div style={{marginTop:8,marginBottom:4,color:"#7a2a2a",fontSize:11}}>RUG FLAGS ⚠️</div>{coin.rugFlags.map((s,i)=><div key={i} style={{color:"#cc4444",fontSize:11,padding:"2px 0"}}>⚠ {s}</div>)}</>}
        {coin.reasons?.length>0&&<><div style={{marginTop:8,marginBottom:4,color:"#2a5a7a",fontSize:11}}>GEM REASONS</div>{coin.reasons.map((r,i)=><div key={i} style={{color:"#44cc88",fontSize:11,padding:"2px 0"}}>+ {r}</div>)}</>}
        {coin.warnings?.length>0&&<><div style={{marginTop:6,marginBottom:4,color:"#7a5a2a",fontSize:11}}>WARNINGS</div>{coin.warnings.map((w,i)=><div key={i} style={{color:"#cc8844",fontSize:11,padding:"2px 0"}}>! {w}</div>)}</>}

        <div style={{ marginTop:12, display:"flex", gap:8 }}>
          <a href={coin.dexUrl} target="_blank" rel="noreferrer" style={{ flex:1, background:"#0a2040", border:"1px solid #1a4a80", color:"#4499cc", padding:"6px 0", borderRadius:4, textAlign:"center", textDecoration:"none", fontSize:11 }}>📊 DexScreener</a>
          <a href={coin.solscanUrl} target="_blank" rel="noreferrer" style={{ flex:1, background:"#0a2040", border:"1px solid #1a4a80", color:"#4499cc", padding:"6px 0", borderRadius:4, textAlign:"center", textDecoration:"none", fontSize:11 }}>🔍 Solscan</a>
        </div>
        <p style={{ color:"#2a4060", fontSize:10, marginTop:12, lineHeight:1.4 }}>⚠️ Not financial advice. Memecoins are extremely high risk. Always DYOR.</p>
      </div>
    </div>
  );
}

// ── LOG PANEL ──────────────────────────────────────────────
function LogPanel({ log, counts, watchlistCount, onFilterClick }) {
  return (
    <div style={{ display:"flex", flexDirection:"column", height:"100%" }}>
      <div style={{ padding:"10px 14px", borderBottom:"1px solid #162030" }}>
        <div style={{ color:"#2a5a7a", fontSize:11, marginBottom:8 }}>SESSION STATS — click any to filter</div>
        <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:6 }}>
          {[
            {label:"Total Coins",  val:counts.total,  color:"#4488aa", f:"ALL"},
            {label:"Strong Buy",   val:counts.strong, color:"#00ff88", f:"STRONG BUY"},
            {label:"Buy",          val:counts.buy,    color:"#88ff44", f:"BUY"},
            {label:"Watch",        val:counts.watch,  color:"#ffcc00", f:"WATCH"},
            {label:"Avoid / Rug",  val:counts.avoid,  color:"#ff4444", f:"AVOID"},
            {label:"Not Verified", val:counts.noai,   color:"#446688", f:"ALL"},
            {label:"Watchlist ⭐", val:watchlistCount,color:"#ffcc00", f:"ALL"},
          ].map(s=>(
            <div key={s.label} onClick={()=>onFilterClick(s.f)}
              style={{ background:"#0a1628", border:"1px solid #1a3a5c", borderRadius:4, padding:"6px 8px", cursor:"pointer" }}
              onMouseEnter={e=>e.currentTarget.style.borderColor="#2a5a8c"}
              onMouseLeave={e=>e.currentTarget.style.borderColor="#1a3a5c"}>
              <div style={{ color:"#446688", fontSize:10 }}>{s.label}</div>
              <div style={{ color:s.color, fontSize:18, fontWeight:"bold" }}>{s.val}</div>
            </div>
          ))}
        </div>
      </div>
      <div style={{ flex:1, overflowY:"auto", padding:"8px 14px" }}>
        <div style={{ color:"#2a5a7a", fontSize:11, marginBottom:8 }}>ACTIVITY LOG</div>
        {log.length===0&&<div style={{ color:"#2a4060", textAlign:"center", paddingTop:20 }}>Waiting for scan...</div>}
        {log.map((entry,i)=>(
          <div key={i} style={{ padding:"3px 0", borderBottom:"1px solid #0a1828", display:"flex", gap:8 }}>
            <span style={{ color:"#2a4060", fontSize:10, minWidth:52 }}>{entry.time}</span>
            <span style={{ fontSize:11, color:entry.type==="success"?"#44cc88":entry.type==="error"?"#cc4444":entry.type==="ai"?"#aa44cc":"#4488aa" }}>{entry.msg}</span>
          </div>
        ))}
      </div>
      <div style={{ padding:"8px 14px", borderTop:"1px solid #162030", color:"#1a3a5c", fontSize:10 }}>
        Click any coin row to see full analysis →
      </div>
    </div>
  );
