/* ============================================================
   TRADER TOOL — self-contained. Initialises when #view-trader
   is mounted by the SPA shell (view:ready event).
   ============================================================ */
(function(){
  "use strict";

  const CONFIG = {
    sources: [
      { name:"Binance ETHUSDT",
        daily:"https://api.binance.com/api/v3/klines?symbol=ETHUSDT&interval=1d&limit=60",
        hourly:"https://api.binance.com/api/v3/klines?symbol=ETHUSDT&interval=1h&limit=48",
        parse:k=>({t:+k[0],o:+k[1],h:+k[2],l:+k[3],c:+k[4]}) },
      { name:"Coinbase ETH-USD",
        daily:"https://api.exchange.coinbase.com/products/ETH-USD/candles?granularity=86400",
        hourly:"https://api.exchange.coinbase.com/products/ETH-USD/candles?granularity=3600",
        parse:k=>({t:+k[0]*1000,o:+k[3],h:+k[2],l:+k[1],c:+k[4]}) },
      { name:"Kraken XETHZUSD",
        daily:"https://api.kraken.com/0/public/OHLC?pair=XETHZUSD&interval=1440",
        hourly:"https://api.kraken.com/0/public/OHLC?pair=XETHZUSD&interval=60",
        parse:k=>({t:+k[0]*1000,o:+k[1],h:+k[2],l:+k[3],c:+k[4]}),
        isKraken:true }
    ],
    zoneLookbackDays:30,
    bollingerPeriod:20,
    bollingerStdDev:2,
    smaTrendPeriod:50,
    confidence:{ knife:0, absorbing:33, reclaimed:66, confirmed:100 },
    fallbackUsdToPhp:58.0,
    fxUrl:"https://open.er-api.com/v6/latest/USD",
    lsPosition:"eth_trader_position_v1",
    lsCurrency:"eth_trader_currency_v1"
  };

  const state = {
    daily:[], hourly:[], price:null, source:null,
    currency:"BOTH", usdToPhp:CONFIG.fallbackUsdToPhp,
    zones:null, indicators:null, confidence:null,
    timer:null
  };

  const $ = id => document.getElementById(id);
  const fmt = (n,d=2)=> n==null?"—":Number(n).toLocaleString(undefined,{minimumFractionDigits:d,maximumFractionDigits:d});
  const fmtMoney = (n,cur)=>{
    if(n==null) return "—";
    if(cur==="USD") return "$"+fmt(n);
    if(cur==="PHP") return "₱"+fmt(n);
    return "$"+fmt(n)+" / ₱"+fmt(n*state.usdToPhp);
  };
  const setText = (id,v)=>{ const e=$(id); if(e) e.textContent=v; };
  const showErr = msg=>{ const b=$("errorBox"); if(b){ b.textContent=msg; b.classList.remove("hidden"); } };
  const clearErr = ()=>{ const b=$("errorBox"); if(b) b.classList.add("hidden"); };

  async function fetchJSON(url){
    const r = await fetch(url,{cache:"no-store"});
    if(!r.ok) throw new Error("HTTP "+r.status);
    return r.json();
  }

  async function loadCandles(){
    clearErr();
    for(const src of CONFIG.sources){
      try{
        const [d,h] = await Promise.all([fetchJSON(src.daily), fetchJSON(src.hourly)]);
        let daily, hourly;
        if(src.isKraken){
          daily  = d.result[Object.keys(d.result).find(k=>k!=="last")].map(src.parse);
          hourly = h.result[Object.keys(h.result).find(k=>k!=="last")].map(src.parse);
        } else {
          daily = d.map(src.parse); hourly = h.map(src.parse);
        }
        daily.sort((a,b)=>a.t-b.t); hourly.sort((a,b)=>a.t-b.t);
        state.daily  = daily.slice(-60);
        state.hourly = hourly.slice(-48);
        state.price  = daily[daily.length-1].c;
        state.source = src.name;
        return true;
      }catch(e){ console.warn("source failed:", src.name, e.message); }
    }
    showErr("All data sources failed. Check your internet / ISP block.");
    return false;
  }

  async function loadFX(){
    try{
      const d = await fetchJSON(CONFIG.fxUrl);
      if(d && d.rates && d.rates.PHP) state.usdToPhp = d.rates.PHP;
    }catch(e){}
  }

  function sma(arr,period,key="c"){
    if(arr.length<period) return null;
    return arr.slice(-period).reduce((s,x)=>s+x[key],0)/period;
  }
  function stdDev(arr,period,mean,key="c"){
    const slice = arr.slice(-period);
    return Math.sqrt(slice.reduce((s,x)=>s+Math.pow(x[key]-mean,2),0)/period);
  }
  function computeIndicators(){
    const d = state.daily;
    const sma20 = sma(d,CONFIG.bollingerPeriod);
    const sd = sma20!=null ? stdDev(d,CONFIG.bollingerPeriod,sma20) : null;
    state.indicators = {
      sma20,
      bbUpper: sma20!=null ? sma20+CONFIG.bollingerStdDev*sd : null,
      bbLower: sma20!=null ? sma20-CONFIG.bollingerStdDev*sd : null,
      sma50: sma(d,CONFIG.smaTrendPeriod)
    };
  }

  function computeZones(){
    const d = state.daily.slice(-CONFIG.zoneLookbackDays);
    if(!d.length) return;
    const floor = Math.min(...d.map(x=>x.l));
    const ceil  = Math.max(...d.map(x=>x.h));
    state.zones = { floor, ceil, mid:(floor+ceil)/2 };
  }

  function computeConfidence(){
    const p=state.price, z=state.zones;
    if(!z || p==null){ state.confidence=null; return; }

    let zoneName, zoneLow, zoneHigh;
    if(p <= z.floor*1.02){ zoneName="FLOOR"; zoneLow=z.floor*0.98; zoneHigh=z.floor*1.02; }
    else if(p < z.mid*0.98){ zoneName="BUY"; zoneLow=z.floor; zoneHigh=z.mid; }
    else if(p <= z.mid*1.02){ zoneName="MID"; zoneLow=z.mid*0.98; zoneHigh=z.mid*1.02; }
    else { zoneName="SELL"; zoneLow=z.mid; zoneHigh=z.ceil; }

    const h=state.hourly;
    const last=h[h.length-2], prev=h[h.length-3], prev2=h[h.length-4];
    if(!last || !prev){ state.confidence=null; return; }

    let pct=0,label="WAIT",why="",desc="";
    const inZone = p>=zoneLow && p<=zoneHigh;
    const bearish = last.c<last.o && last.c<prev.c;
    const bullish = last.c>last.o;
    const higherClose = last.c>prev.h;
    const body = Math.abs(last.c-last.o)||0.0001;
    const lowerWick = Math.min(last.o,last.c)-last.l;
    const wickRatio = lowerWick/body;

    if(!inZone){
      pct=0; label="NEUTRAL"; desc="Price is outside the buy/sell zones. Wait.";
      why="Not in an actionable zone.";
    } else if(zoneName==="BUY"||zoneName==="FLOOR"){
      if(bearish && last.l<prev.l){
        pct=CONFIG.confidence.knife; label="WAIT";
        desc="Still falling — catching a knife."; why="1H red candle making a lower low.";
      } else if(wickRatio>1.0){
        pct=CONFIG.confidence.absorbing; label="WATCH";
        desc="Buyers absorbing the dip."; why="Lower wick > body — sellers rejected.";
      } else if(bullish && last.c>prev.c){
        pct=CONFIG.confidence.reclaimed; label="WATCH";
        desc="Reclaiming — 1H green close above prior close."; why="Green 1H close above previous.";
      } else if(higherClose && prev2 && prev.c>prev2.c){
        pct=CONFIG.confidence.confirmed; label="CONFIRM";
        desc="Confirmed — 1H close above prior high and holding."; why="Higher close + 2 consecutive up closes.";
      } else {
        pct=15; label="WATCH"; desc="In zone, no clear signal yet."; why="Inconclusive candle.";
      }
    } else if(zoneName==="SELL"){
      const upperWick = last.h - Math.max(last.o,last.c);
      const upRatio = upperWick/body;
      if(bullish && last.c>prev.c && last.c<prev.h){
        pct=66; label="WATCH"; desc="Pushing into resistance — watch for rejection."; why="Green 1H but not above prior high.";
      } else if(upRatio>1.0){
        pct=100; label="CONFIRM"; desc="Rejection — long upper wick."; why="Upper wick > body — buyers knocked back.";
      } else {
        pct=33; label="WATCH"; desc="In sell zone — watch for stall."; why="No clear rejection yet.";
      }
    } else {
      pct=0; label="NEUTRAL"; desc="Middle of the range — do nothing."; why="Poor risk/reward.";
    }

    let tax=null;
    if(zoneName==="BUY"||zoneName==="FLOOR") tax=((p-zoneLow)/zoneLow)*100;
    else if(zoneName==="SELL") tax=((zoneHigh-p)/zoneHigh)*100;

    state.confidence = { pct, label, desc, why, zoneName, zoneLow, zoneHigh, tax };
  }

  function renderPrice(){
    const p=state.price;
    if(p==null) setText("livePrice","—");
    else if(state.currency==="BOTH") $("livePrice").textContent = "$"+fmt(p)+"  ·  ₱"+fmt(p*state.usdToPhp);
    else setText("livePrice", fmtMoney(p,state.currency));
    setText("priceSub", p==null?"loading…":("1 ETH · "+(state.currency==="BOTH"?"USD & PHP":state.currency)));
    setText("sourcePill", state.source||"—");
    const sp=$("sourcePill"); if(sp) sp.className = "pill "+(state.source?"blue":"muted");
    setText("updatedAt", new Date().toLocaleTimeString());
  }

  function renderZones(){
    const z=state.zones, p=state.price;
    if(!z) return;
    const range=z.ceil-z.floor||1;
    const marker=$("zoneMarker");
    if(marker) marker.style.left = Math.min(100,Math.max(0,((p-z.floor)/range)*100))+"%";
    setText("floorLabel","Floor "+fmtMoney(z.floor,state.currency));
    setText("midLabel","Mid "+fmtMoney(z.mid,state.currency));
    setText("ceilLabel","Ceil "+fmtMoney(z.ceil,state.currency));
    const rows=[
      ["Buy / Support", fmtMoney(z.floor,state.currency)+" – "+fmtMoney(z.mid,state.currency),
       "Demand zone — wait for 1H confirmation before buying."],
      ["Middle", fmtMoney(z.mid*0.98,state.currency)+" – "+fmtMoney(z.mid*1.02,state.currency),
       "No-man's-land — poor risk/reward, do nothing."],
      ["Sell / Resistance", fmtMoney(z.mid,state.currency)+" – "+fmtMoney(z.ceil,state.currency),
       "Supply zone — watch for rejection to trim."],
      ["Invalidation floor", "Below "+fmtMoney(z.floor*0.98,state.currency),
       "Support failed — step aside."]
    ];
    const tb=$("zoneTable");
    if(tb) tb.innerHTML = rows.map(r=>
      `<tr><td>${r[0]}</td><td class="mono">${r[1]}</td><td>${r[2]}</td></tr>`).join("");
  }

  function renderIndicators(){
    const i=state.indicators, p=state.price;
    if(!i) return;
    setText("sma20", fmtMoney(i.sma20,state.currency));
    setText("bbUpper", fmtMoney(i.bbUpper,state.currency));
    setText("bbLower", fmtMoney(i.bbLower,state.currency));
    setText("sma50", fmtMoney(i.sma50,state.currency));
    if(i.sma50!=null && p!=null){
      const bull=p>i.sma50, el=$("trendState");
      if(el){ el.className="pill "+(bull?"green":"red");
        el.textContent=bull?"Above 50-day SMA (bullish)":"Below 50-day SMA (bearish)"; }
    }
  }

  function renderConfidence(){
    const c=state.confidence;
    if(!c){ setText("confStatus","—"); return; }
    const cmap={ WAIT:"red", WATCH:"yellow", CONFIRM:"green", NEUTRAL:"muted" };
    const cs=$("confStatus");
    if(cs) cs.innerHTML = `<span class="pill ${cmap[c.label]||"muted"}">${c.label}</span> ${c.desc}`;
    setText("confDesc","Zone: "+c.zoneName);
    setText("confPct", c.pct+"%");
    const fill=$("confFill");
    if(fill){
      fill.style.width=c.pct+"%";
      fill.style.background = c.pct>=100?"var(--green)":c.pct>=66?"var(--yellow)":c.pct>0?"var(--red)":"var(--muted)";
    }
    setText("safetyTax", c.tax==null?"—":(c.tax>=0?"+":"")+c.tax.toFixed(2)+"%");
    setText("confWhy", c.why);
  }

  function loadPosition(){
    try{ const r=localStorage.getItem(CONFIG.lsPosition); return r?JSON.parse(r):null; }
    catch(e){ return null; }
  }
  function savePosition(){
    const buy=parseFloat($("buyPrice").value), sell=parseFloat($("sellPrice").value), amt=parseFloat($("amount").value);
    if(isNaN(buy)){ alert("Enter a buy price"); return; }
    localStorage.setItem(CONFIG.lsPosition, JSON.stringify({buy,sell:isNaN(sell)?null:sell,amount:isNaN(amt)?null:amt,savedAt:Date.now()}));
    renderPosition();
  }
  function renderPosition(){
    const pos=loadPosition(), p=state.price, out=$("posResult");
    if(!out) return;
    if(!pos){ out.innerHTML='<div class="sub">No position saved.</div>'; return; }
    const cur=pos.sell??p;
    const pnlPct=pos.buy?((cur-pos.buy)/pos.buy)*100:null;
    const pnlAbs=pos.amount!=null&&pnlPct!=null?(cur-pos.buy)*pos.amount:null;
    const status=pos.sell==null?"OPEN (tracking live)":"CLOSED at "+fmtMoney(pos.sell,state.currency);
    const color=pnlPct==null?"muted":pnlPct>=0?"green":"red";
    out.innerHTML=`
      <div class="kv"><span>Buy</span><span class="mono">${fmtMoney(pos.buy,state.currency)}</span></div>
      <div class="kv"><span>Sell / current</span><span class="mono">${fmtMoney(cur,state.currency)}</span></div>
      <div class="kv"><span>Amount</span><span class="mono">${pos.amount??"—"} ETH</span></div>
      <div class="kv"><span>Status</span><span>${status}</span></div>
      <div class="kv"><span>P&amp;L</span><span class="pill ${color}">${pnlPct==null?"—":(pnlPct>=0?"+":"")+pnlPct.toFixed(2)+"%"}${pnlAbs!=null?" · "+fmtMoney(pnlAbs,state.currency):""}</span></div>
      <div class="kv"><span>Saved</span><span class="mono">${new Date(pos.savedAt).toLocaleString()}</span></div>
    `;
    if(!$("buyPrice").value) $("buyPrice").value=pos.buy;
    if(pos.sell && !$("sellPrice").value) $("sellPrice").value=pos.sell;
    if(pos.amount && !$("amount").value) $("amount").value=pos.amount;
  }

  function setCurrency(cur){
    state.currency=cur;
    localStorage.setItem(CONFIG.lsCurrency,cur);
    document.querySelectorAll(".curBtn").forEach(b=>b.classList.toggle("active",b.dataset.cur===cur));
    renderPrice(); renderZones(); renderIndicators(); renderPosition();
  }

  async function refresh(){
    const ok=await loadCandles();
    if(!ok) return;
    computeIndicators(); computeZones(); computeConfidence();
    renderPrice(); renderZones(); renderIndicators(); renderConfidence(); renderPosition();
  }

  let bound=false;
  function bind(){
    if(bound) return; bound=true;

    const savedCur=localStorage.getItem(CONFIG.lsCurrency);
    if(savedCur) state.currency=savedCur;
    document.querySelectorAll(".curBtn").forEach(b=>{
      b.classList.toggle("active", b.dataset.cur===state.currency);
      b.addEventListener("click", ()=>setCurrency(b.dataset.cur));
    });
    $("btnRefresh").addEventListener("click", refresh);
    $("btnSavePos").addEventListener("click", savePosition);
    $("btnClearPos").addEventListener("click", ()=>{
      localStorage.removeItem(CONFIG.lsPosition);
      $("buyPrice").value=""; $("sellPrice").value=""; $("amount").value="";
      renderPosition();
    });
  }

  async function start(){
    if(!$("view-trader")) return;
    bind();
    await loadFX();
    await refresh();
    if(state.timer) clearInterval(state.timer);
    state.timer = setInterval(refresh, 60000);
  }

  // The shell dispatches "view:ready" after injecting trader.html + loading this script.
  window.addEventListener("view:ready", e=>{
    if(e.detail && e.detail.view==="trader") start();
  });
  // If script is ever loaded when view is already present (e.g. direct init), start anyway.
  if(document.getElementById("view-trader")) start();
})();