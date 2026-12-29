const S={document:null,columns:[],settings:null,live:new Map(),timers:new Map(),countdownTimer:null,rpcUrlHidden:true,appVersion:'',availableUpdate:null,updateCheckInFlight:false,unlocked:false,rpcUsage:null};const $=id=>document.getElementById(id);const n=(v,d=2)=>v==null?'—':Number(v).toLocaleString(undefined,{maximumFractionDigits:d});
function applySensitiveVisibility(){$('hide-sensitive-data').checked=S.rpcUrlHidden;$('settings-rpc').type=S.rpcUrlHidden?'password':'url';for(const i of [1,2])$('settings-rpc-fallback'+i).type=S.rpcUrlHidden?'password':'url'}function renderHotWalletAddress(){$('hot-wallet-address').textContent=S.settings?.hotWalletAddress||'—'}
function el(tag,text,cls){const x=document.createElement(tag);if(text!=null)x.textContent=text;if(cls)x.className=cls;return x}function input(type,value,field,cls=''){const x=el('input');x.type=type;x.value=value??'';x.dataset.field=field;x.className=cls;return x}
const liveColumns=['funding','endingIn','allowedDays','cancelDelay','rentalRate','rentalCost','reservationBid','reservationCurrency','minimumTakeoverBid','reservationPremiumPerDay','allInCostPerDay','defenderPrincipalRefund','ownerPremiumShareIfOutbidNow','atlasLocked','holdingFraction','bonusIfOutbidNow','estimatedPointsPerDay','estimatedPoints','positionStatus'];
const compactLabels={funding:'Check',endingIn:'Ending In',allowedDays:'Allowed Days',cancelDelay:'Cancel Delay',rentalRate:'Rate/d',rentalCost:'Rent total',reservationBid:'Bid',reservationCurrency:'Currency',minimumTakeoverBid:'Next bid',reservationPremiumPerDay:'Bid/d',allInCostPerDay:'All-in/d',defenderPrincipalRefund:'Refund',ownerPremiumShareIfOutbidNow:'Owner share',atlasLocked:'Locked',holdingFraction:'Held %',bonusIfOutbidNow:'Bonus',estimatedPointsPerDay:'Pts/d',estimatedPoints:'Pts total',positionStatus:'Our bid'};
const baseColumns=[{id:'enabled',short:'On',full:'Enabled'},{id:'label',short:'Fleet',full:'Fleet name'},{id:'contractAddress',short:'Contract',full:'Rental contract'},{id:'requestedDuration',short:'Days',full:'Requested duration (days)'},{id:'estimatedNetValueAtlas',short:'Net value/d',full:'Estimated net value / day (ATLAS)'},{id:'maximumRentalRate',short:'Max rate/d',full:'Maximum rental rate / day (ATLAS)'},{id:'maximumReservationBid',short:'Max bid',full:'Maximum reservation bid (ATLAS)'},{id:'canSafelyOperate',short:'Safe',full:'Safe to operate'},{id:'comment',short:'Note',full:'Note'},{id:'lcfs',short:'LCFS',full:'Last-come-first-serve'}];
const tableColumnOrder=['enabled','label','contractAddress','requestedDuration','estimatedNetValueAtlas','maximumRentalRate','maximumReservationBid','funding','canSafelyOperate','comment','endingIn','allowedDays','cancelDelay','lcfs','rentalRate','rentalCost','reservationBid','reservationCurrency','positionStatus','minimumTakeoverBid','reservationPremiumPerDay','allInCostPerDay','defenderPrincipalRefund','ownerPremiumShareIfOutbidNow','atlasLocked','holdingFraction','bonusIfOutbidNow','estimatedPointsPerDay','estimatedPoints'];
function positionStatusValue(status,defender){if(!defender)return 'NO BID';return status==='defending'?'OURS — HOLDING':status==='unknown'?'UNKNOWN — BIDDING':'OTHER — BIDDING'}
function endingInValue(endsAtMs){if(endsAtMs==null)return '—';const hours=Math.max(0,Math.ceil((endsAtMs-Date.now())/3600000));return `${Math.floor(hours/24)}d ${hours%24}h`}function liveValue(e,id){const r=S.live.get(e.id);if(r&&!r.ok)return '—';const row=r?.row,s=row?.snapshot,p=row?.position;return({endingIn:endingInValue(s?.activeRentalEndsAtMs),allowedDays:RulesDisplay.allowedDays(s),cancelDelay:RulesDisplay.cancelDelay(s?.cancelDelaySeconds),rentalRate:s?n(s.rentalRateAtlasPerDay):'—',rentalCost:row?n(row.rentalCostAtlas):'—',reservationBid:s?.reservationCurrency==='POINTS'?n(s.reservationBidPoints):s?.reservationBidAtlas==null?'—':n(s.reservationBidAtlas),reservationCurrency:RulesDisplay.reservationCurrency(s),minimumTakeoverBid:s?n(RulesDisplay.nextBid(s.currentMinimumBidAtlas??s.minimumTakeoverBidAtlas)):'—',reservationPremiumPerDay:row?.reservationPremiumPerDayAtlas==null?'—':n(row.reservationPremiumPerDayAtlas),allInCostPerDay:row?.allInCostPerDayAtlas==null?'—':n(row.allInCostPerDayAtlas),defenderPrincipalRefund:row?.defenderPrincipalRefundAtlas==null?'—':n(row.defenderPrincipalRefundAtlas),ownerPremiumShareIfOutbidNow:row?.ownerPremiumShareIfOutbidNowAtlas==null?'—':n(row.ownerPremiumShareIfOutbidNowAtlas),atlasLocked:p?n(p.atlasLocked):'—',holdingFraction:row?.holdingFraction==null?'—':n(row.holdingFraction*100,1),bonusIfOutbidNow:row?.bonusIfOutbidNowAtlas==null?'—':n(row.bonusIfOutbidNowAtlas),estimatedPointsPerDay:s?n(s.effectivePointsPerDay):'—',estimatedPoints:row?n(row.estimatedPoints):'—',positionStatus:p?positionStatusValue(p.status,s?.reservationDefender):'—'})[id]??'—'}
// Rejected input stays out of the watchlist. Never replace an active contract
// or copy an edited row's LCFS settings onto another fleet with the same address.
const rejectedContracts = new WeakMap();

function contractCell(entry) {
  const td = el('td');
  const rejected = rejectedContracts.get(entry);
  const x = input('text', entry.contractAddress || rejected || '', 'contractAddress', 'contract');
  const notice = el('div', '', 'contract-warning');
  notice.setAttribute('role', 'alert');

  function warn(candidate) {
    const conflict = S.document.entries.find(other => other !== entry && candidate && other.contractAddress === candidate);
    let issue = '';
    if (conflict) {
      const fleet = S.live.get(conflict.id)?.row?.snapshot?.fleetName || conflict.label;
      const row = RulesDisplay.sorted(S.document.entries, S.live).indexOf(conflict) + 1;
      issue = fleet ? `Duplicate of ${fleet} (row ${row}).` : `Duplicate of row ${row}.`;
    } else if (!RulesDisplay.validContractAddress(candidate)) {
      issue = 'Enter a valid Solana address.';
    }
    const action = entry.contractAddress ? 'Original contract kept.' : 'Row not saved.';
    notice.textContent = issue ? issue + ' ' + action : '';
    notice.hidden = !issue;
    x.setAttribute('aria-invalid', String(Boolean(issue)));
    return Boolean(issue);
  }

  if (rejected && !warn(rejected)) {
    // Removing the original must never automatically arm the rejected duplicate.
    rejectedContracts.delete(entry);
    x.value = entry.contractAddress;
  } else if (!rejected) notice.hidden = true;

  x.addEventListener('input', () => warn(x.value.trim()));
  x.addEventListener('change', async () => {
    const address = x.value.trim();
    if (warn(address)) {
      rejectedContracts.set(entry, address);
      x.value = entry.contractAddress || address;
      return;
    }
    rejectedContracts.delete(entry);
    x.value = address;
    if (address === entry.contractAddress) return;
    entry.contractAddress = address;
    S.live.delete(entry.id);
    clearTimeout(S.timers.get(entry.id));
    await saveAndRefresh(entry);
  });
  td.append(x, notice);
  return td;
}

async function saveAndRefresh(entry, reload = true) {
  if (!entry.contractAddress) return;
  const address = entry.contractAddress;
  if (await save() && reload && entry.contractAddress === address && S.document.entries.includes(entry)) {
    await refresh([entry.id]).catch(() => scheduleEntryRefresh(entry.id));
  }
}

function editableCell(entry,field,type='text',value=entry[field],cls='') {
  const td=el('td');
  const x=input(type,value,field,cls);
  if(type==='checkbox'){x.checked=Boolean(value);x.value=''}
  x.addEventListener('change',async()=>{
    entry[field]=type==='checkbox'?x.checked:type==='number'?(x.value===''?null:Number(x.value)):x.value.trim();
    await saveAndRefresh(entry, ['maximumReservationBidAtlas','maximumRentalRateAtlasPerDay','lcfs','enabled'].includes(field));
  });
  td.append(x);
  return td;
}
function fleetNameCell(entry){const result=S.live.get(entry.id);return el('td',result?.ok?(result.row.snapshot.fleetName||'Unnamed fleet'):'Resolved from chain','fleet-name')}function durationCell(entry){const td=el('td'),x=input('number',entry.requestedDurationSeconds/86400,'requestedDurationDays','small');x.min='0.0416667';x.max='93';x.step='0.0416667';x.addEventListener('change',()=>{entry.requestedDurationSeconds=Number(x.value)*86400;render();void saveAndRefresh(entry)});td.append(x);return td}
function baseCell(entry,id){const cells={enabled:()=>editableCell(entry,'enabled','checkbox'),label:()=>fleetNameCell(entry),contractAddress:()=>contractCell(entry),requestedDuration:()=>durationCell(entry),estimatedNetValueAtlas:()=>editableCell(entry,'estimatedNetValueAtlas','number',entry.estimatedNetValueAtlas,'small'),maximumRentalRate:()=>editableCell(entry,'maximumRentalRateAtlasPerDay','number',entry.maximumRentalRateAtlasPerDay,'small'),maximumReservationBid:()=>editableCell(entry,'maximumReservationBidAtlas','number',entry.maximumReservationBidAtlas,'small'),canSafelyOperate:()=>editableCell(entry,'canSafelyOperate','checkbox'),comment:()=>editableCell(entry,'comment','text',entry.comment,'comment'),lcfs:()=>editableCell(entry,'lcfs','checkbox')};const cell=cells[id]?.();if(!cell)return null;const column=baseColumns.find(c=>c.id===id),field=cell.querySelector('input'),value=field?(field.type==='checkbox'?(field.checked?'Yes':'No'):field.value):(cell.textContent||'—');cell.title=`${column?.full??id}: ${value||'—'}`;return cell}
function fundingValue(entry){const result=S.live.get(entry.id),row=result?.row,f=row?.funding;if(!result?.ok||result.source!=='live'||!f||!RulesDisplay.fundingIsFresh(f.checkedAtMs)||row.entry.contractAddress!==entry.contractAddress||row.entry.requestedDurationSeconds!==entry.requestedDurationSeconds||row.entry.lcfs!==entry.lcfs||row.entry.maximumReservationBidAtlas!==entry.maximumReservationBidAtlas||row.entry.maximumRentalRateAtlasPerDay!==entry.maximumRentalRateAtlasPerDay)return null;return f}
function checkCell(entry) {
  const result = S.live.get(entry.id);
  const snapshot = result?.ok && result.source === 'live' && result.row.entry.contractAddress === entry.contractAddress
    ? result.row.snapshot : null;
  const durationWarning = RulesDisplay.durationWarning(entry.requestedDurationSeconds, snapshot);
  const contractWarning = snapshot?.reservationsAllowed === false;
  const funding = fundingValue(entry);
  const status = funding?.status ?? 'unknown';
  const lcfsConfigured = entry.enabled && entry.lcfs && entry.canSafelyOperate && S.settings?.useHeliusSender && S.settings?.hotWalletAddress;
  const finding = snapshot && funding && lcfsConfigured ? result.row.preflight : null;
  const preflight = finding?.expiresAtMs > Date.now() ? finding : null;
  const preflightLabel = RulesDisplay.preflightLabel(preflight?.status);
  const blockers = [
    durationWarning && 'Days out of range',
    contractWarning && 'Reservations closed',
    !['unavailable', 'stale'].includes(preflight?.status) && (preflight?.status !== 'simulation-failed' || status !== 'short') && preflightLabel,
  ].filter(Boolean);
  const label = blockers[0] || (status === 'ready' ? preflightLabel : null) || RulesDisplay.fundingLabel(funding);
  const style = blockers.length ? 'check-error' : status === 'ready' && preflightLabel ? 'funding-unknown' : `funding-${status}`;
  const cell = el('td', label, `live ${style}`);
  const fundingDetail = funding
    ? `${entry.lcfs ? 'LCFS on: rent plus bid. ' : 'LCFS off: rent only. '}${funding.limitDetail ? funding.limitDetail + ' ' : ''}`
      + `Available: ${n(funding.availableAtlas)} ATLAS. Required bid: ${n(funding.bidAtlas)}. Rent escrow: ${n(funding.escrowAtlas)}. Total required: ${n(funding.requiredAtlas)}. `
      + `Balance checked at ${new Date(funding.checkedAtMs).toLocaleTimeString()}. Refreshes every ${RulesDisplay.fundingRefreshMs / 60_000} minutes. This estimate deducts pending bids in this app and excludes existing escrow and expected refunds. Other apps can spend from the same wallet.`
    : 'Funding unavailable or stale. Waiting for a fresh balance and contract check.';
  cell.title = [durationWarning, contractWarning && 'This contract is closed, closing, or has reservations disabled.',
    preflight?.detail || (lcfsConfigured && 'No current early LCFS simulation result.'), fundingDetail].filter(Boolean).join('\n');
  return cell;
}
function liveCell(entry,id){if(id==='funding')return checkCell(entry);const value=liveValue(entry,id),column=S.columns.find(x=>x.id===id),td=el('td',value,'live');if(id==='positionStatus'){const status=S.live.get(entry.id)?.row?.position?.status;td.classList.add('our-bid',status==='defending'?'ours':status==='unknown'?'unknown':'other');td.title=status==='unknown'?'Profile ownership could not be verified; acquisition-first fallback active':`${column?.label??id}: ${value}`}else td.title=id==='atlasLocked'?`Bid + rent escrow: ${value}`:id==='endingIn'?RulesDisplay.utc(S.live.get(entry.id)?.row?.snapshot?.activeRentalEndsAtMs):`${column?.label??id}: ${value}`;return td}
function cacheAge(fetchedAtMs){const minutes=Math.max(0,Math.floor((Date.now()-fetchedAtMs)/60000));if(minutes<60)return `${minutes}m`;const hours=Math.floor(minutes/60);if(hours<24)return `${hours}h ${minutes%60}m`;return `${Math.floor(hours/24)}d ${hours%24}h`}function render(){if($('rental-rules-body').contains(document.activeElement)&&document.activeElement?.tagName==='INPUT'){S.renderPending=true;return}S.renderPending=false;const head=$('table-head'),body=$('rental-rules-body');head.replaceChildren();const visible=tableColumnOrder.filter(id=>S.document.visibleColumns.includes(id));for(const id of visible){const base=baseColumns.find(c=>c.id===id),column=S.columns.find(c=>c.id===id),th=el('th',base?.short??compactLabels[id]??column?.label??id);th.title=id==='atlasLocked'?'Bid + rent escrow':base?.full??column?.label??id;head.append(th)}head.append(el('th',''));body.replaceChildren();for(const entry of RulesDisplay.sorted(S.document.entries,S.live)){const tr=el('tr');for(const id of visible)tr.append(baseCell(entry,id)??liveCell(entry,id));const actions=el('td');const review=el('button','Review');review.disabled=!entry.contractAddress;review.onclick=()=>openReview(entry);const remove=el('button','Remove');remove.onclick=async()=>{S.document.entries=S.document.entries.filter(x=>x.id!==entry.id);await save();render()};actions.append(review,remove);tr.append(actions);const res=S.live.get(entry.id),index=visible.indexOf('contractAddress'),statusCell=tr.children[index>=0?index:0]??actions;if(res&&!res.ok)statusCell.append(el('div',res.error,'row-error'));else if(res?.source==='cache')statusCell.append(el('div',`Cached — ${cacheAge(res.fetchedAtMs)} old${res.error?`: ${res.error}`:''}`,'row-error'));body.append(tr)}$('table-footer').colSpan=visible.length+1;summary();applySensitiveVisibility()}
// Serialize writes to the shared temporary file and snapshot each edit before waiting.
let watchlistWrite = Promise.resolve();
function save() {
  const entries = S.document.entries.filter(entry => entry.contractAddress);
  const snapshot = structuredClone({ ...S.document, entries });
  const draft = entries.length !== S.document.entries.length;
  const state = $('save-state');
  state.textContent = 'Saving…';
  const write = watchlistWrite.then(() => window.fleetRentalBot.saveWatchlist(snapshot));
  watchlistWrite = write.catch(() => {});
  return write.then(() => {
    state.textContent = draft ? 'Saved valid rows. Rows without a unique contract are unsaved.' : 'Saved';
    renderLcfsOutcomes();
    return true;
  }, error => {
    state.textContent = error.message || 'Save failed';
    return false;
  });
}
function addRow(){S.document.entries.push({id:crypto.randomUUID(),label:'',contractAddress:'',requestedDurationSeconds:2073600,estimatedNetValueAtlas:null,maximumRentalRateAtlasPerDay:0,maximumReservationBidAtlas:0,canSafelyOperate:true,enabled:true,comment:'',lcfs:false});render();const rows=$('rental-rules-body').querySelectorAll('tr');rows[rows.length-1].querySelector('[data-field=contractAddress]').focus()}
function summary(){}
function scheduleCountdownRender(){clearTimeout(S.countdownTimer);S.countdownTimer=setTimeout(()=>{render();scheduleCountdownRender()},60000)}
async function scheduleEntryRefresh(id, result = S.live.get(id)) {
  const delay = result?.ok ? await window.fleetRentalBot.getNextRefreshDelay([result.row.snapshot.activeRentalEndsAtMs ?? null]) : 300000;
  if (S.live.get(id) !== result || !S.document.entries.some(entry => entry.id === id && entry.enabled)) return;
  clearTimeout(S.timers.get(id));
  const retryDelay = result?.source === 'cache' ? Math.min(delay, 60000) : delay;
  S.timers.set(id, setTimeout(() => void refresh([id]).catch(error => {
    $('save-state').textContent = error.message || 'Refresh unavailable';
    void scheduleEntryRefresh(id);
  }), retryDelay));
}
async function refreshFunding() {
  clearTimeout(S.fundingTimer);
  try {
    const settings = S.settings;
    const items = await window.fleetRentalBot.refreshFunding();
    if (settings !== S.settings) return;
    const changedIds = [];
    for (const item of items) {
      const result = S.live.get(item.id);
      const entry = S.document.entries.find(candidate => candidate.id === item.id);
      if (!result?.ok || result.source !== 'live' || result.fetchedAtMs !== item.fetchedAtMs || !entry?.enabled
        || entry.contractAddress !== item.contractAddress || entry.requestedDurationSeconds !== item.requestedDurationSeconds
        || entry.lcfs !== item.lcfs || entry.canSafelyOperate !== item.canSafelyOperate
        || entry.maximumReservationBidAtlas !== item.maximumReservationBidAtlas
        || entry.maximumRentalRateAtlasPerDay !== item.maximumRentalRateAtlasPerDay) continue;
      if (item.refreshNeeded) changedIds.push(item.id);
      result.row.funding = item.funding;
      result.row.preflight = item.preflight;
    }
    render();
    if (changedIds.length) await refresh(changedIds);
  } catch {} finally {
    S.fundingTimer = setTimeout(() => void refreshFunding(), RulesDisplay.fundingRefreshMs);
  }
}
async function scheduleCachedRefreshes(){await Promise.all([...S.live.entries()].map(([id,result])=>scheduleEntryRefresh(id,result)))}
const entryRefreshRequests = new Map();
async function refresh(entryIds) {
  const settings = S.settings;
  const request = Symbol();
  const requested = new Set(entryIds ?? S.document.entries.map(entry => entry.id));
  for (const id of requested) entryRefreshRequests.set(id, request);
  try {
    const results = await window.fleetRentalBot.refreshWatchlist(entryIds);
    if (settings !== S.settings) return;
    const accepted = results.filter(result => {
      if (entryRefreshRequests.get(result.id) !== request) return false;
      const entry = S.document.entries.find(candidate => candidate.id === result.id);
      return entry?.enabled && (!result.ok || result.row.entry.contractAddress === entry.contractAddress);
    });
    for (const result of accepted) S.live.set(result.id, result);
    render();
    renderBonusStrategy();
    await Promise.all(accepted.map(result => scheduleEntryRefresh(result.id, result)));
  } finally {
    for (const id of requested) if (entryRefreshRequests.get(id) === request) entryRefreshRequests.delete(id);
  }
}
function columns(){const p=$('column-options');p.replaceChildren();const choices=tableColumnOrder.map(id=>S.columns.find(c=>c.id===id)).filter(Boolean);for(const c of tableColumnOrder.filter(id=>choices.some(choice=>choice.id===id)).map(id=>choices.find(choice=>choice.id===id))){const l=el('label'),x=input('checkbox');x.checked=S.document.visibleColumns.includes(c.id);x.onchange=async()=>{const set=new Set(S.document.visibleColumns);x.checked?set.add(c.id):set.delete(c.id);S.document.visibleColumns=[...set];await save();render()};l.append(x,document.createTextNode(c.label));p.append(l)}}
async function openReview(e){const d=$('review-dialog');d.dataset.entryId=e.id;$('review-title').textContent=e.label||'Reservation Review';$('review-loading').hidden=false;$('review-content').hidden=true;$('review-blocked').hidden=true;d.showModal();try{const r=await window.fleetRentalBot.prepareReservationReview(e.id);$('review-loading').hidden=true;if(r.kind==='blocked'){$('review-blocked').textContent=`${r.plan.reason}: ${r.plan.detail}`;$('review-blocked').hidden=false;return}$('review-summary').textContent=`${r.plan.action.toUpperCase()} · ${n(r.plan.bidAtlas)} ATLAS · ${n(r.plan.requestedDurationSeconds/86400)} days`;const list=$('review-instructions');list.replaceChildren();for(const i of r.instructions){const c=el('div',`#${i.index+1} ${i.programAddress} · ${i.dataBytes} bytes`,'instruction');for(const a of i.accounts)c.append(el('code',`${a.address} · role ${a.role}`));list.append(c)}$('review-content').hidden=false}catch(err){$('review-loading').hidden=true;$('review-blocked').textContent=err.message;$('review-blocked').hidden=false}}
async function simulate(){const r=await window.fleetRentalBot.simulateReservation($('review-dialog').dataset.entryId);const box=$('simulation-result');box.hidden=false;if(r.kind==='blocked'){$('simulation-status').textContent='BLOCKED';$('simulation-logs').textContent=r.plan.detail;return}$('simulation-status').textContent=r.simulation.ok?'SIMULATION PASSED':'SIMULATION FAILED';$('simulation-units').textContent=`${n(r.simulation.unitsConsumed,0)} compute units`;$('simulation-logs').textContent=[r.simulation.error,...r.simulation.logs].filter(Boolean).join('\n')}
function setDrawer(open){$('settings-overlay').hidden=!open;$('settings-overlay').setAttribute('aria-hidden',String(!open))}
async function loadPlayerFaction(){const label=$('profile-faction'),profile=$('settings-profile').value.trim();if(!profile){label.textContent='—';label.title='No Player Profile configured';return null}label.textContent='Checking…';label.title='Resolving faction from the on-chain ProfileFaction account';try{const result=await window.fleetRentalBot.getPlayerFaction();label.textContent=result.faction||'Unknown';label.title=result.faction?`Faction registered on chain: ${result.faction}`:'Player Profile has no registered faction';return result}catch(error){label.textContent='Unknown';label.title=error?.message||String(error);return null}}
$('rpc-route-refresh').onclick=()=>void loadLimiterStatus();
async function loadLimiterStatus(){try{const status=await window.fleetRentalBot.getRpcLimiterStatus();$('rpc-route-info').textContent='Last confirmed: '+(status.active||'None')+(status.lastSwitch?' · '+status.lastSwitch.reason+' · '+new Date(status.lastSwitch.at).toLocaleString():'');for(const i of [1,2])$('settings-rpc-fallback'+i).placeholder=status.configured?.[i-1]?'Saved securely · leave blank to keep':'Optional';$('limiter-source').textContent=`Dedicated · ${n(status.requestsPerSecond,1)} req/s`;$('limiter-state-path').textContent='Shared only by MUD / ONI / UST';return status}catch(error){const message=error?.message||String(error);$('limiter-source').textContent='Status unavailable';$('limiter-state-path').textContent=message;return null}}
function currentUtcDate(){return new Date().toISOString().slice(0,10)}
function fillRpcSelect(select,values,selected,label=value=>value){select.replaceChildren();for(const value of values){const option=el('option',label(value));option.value=value;select.append(option)}select.value=values.includes(selected)?selected:values[0]}
function rpcRowsForInstance(){const instance=$('rpc-usage-instance').value;return (S.rpcUsage?.rows||[]).filter(row=>instance==='all'||row.instance===instance)}
function populateRpcMethods(){const selected=$('rpc-usage-method').value||'all',methods=['all',...new Set(rpcRowsForInstance().map(row=>row.method))];fillRpcSelect($('rpc-usage-method'),methods,selected,value=>value==='all'?'All':value)}
function renderRpcUsage(){const summary=S.rpcUsage,content=$('rpc-usage-content'),empty=$('rpc-usage-empty');if(!summary?.available){content.hidden=true;empty.hidden=false;$('rpc-usage-period').textContent=`${summary?.utcDate||currentUtcDate()} UTC · No telemetry recorded`;return}const method=$('rpc-usage-method').value,rows=rpcRowsForInstance().filter(row=>method==='all'||row.method===method),requests=rows.reduce((sum,row)=>sum+row.requests,0),retries=rows.reduce((sum,row)=>sum+row.retries,0),dayTotal=summary.totalRequests||0;content.hidden=false;empty.hidden=true;$('rpc-usage-period').textContent=`${summary.utcDate===currentUtcDate()?'UTC day in progress':'Completed UTC day'} · ${summary.utcDate}`;$('rpc-usage-total').textContent=n(dayTotal,0);$('rpc-usage-filtered').textContent=n(requests,0);$('rpc-usage-share').textContent=dayTotal?`${n(requests/dayTotal*100,1)}%`:'0%';$('rpc-usage-retries').textContent=n(retries,0);$('rpc-usage-updated').textContent=`Last updated: ${summary.lastUpdatedAt?new Date(summary.lastUpdatedAt).toISOString():'—'}`;const body=$('rpc-usage-body');body.replaceChildren();for(const row of rows){const tr=el('tr');for(const value of [row.method,n(row.requests,0),dayTotal?`${n(row.requests/dayTotal*100,1)}%`:'0%',n(row.retries,0),`${row.instance} / ${row.provider}`])tr.append(el('td',value));body.append(tr)}}
async function loadRpcUsage(utcDate=currentUtcDate()){S.rpcUsage=null;$('rpc-usage-content').hidden=true;$('rpc-usage-empty').hidden=false;$('rpc-usage-empty').textContent='Loading telemetry…';try{const summary=await window.fleetRentalBot.getRpcUsageDay(utcDate);S.rpcUsage=summary;const dates=[...new Set([summary.utcDate,...summary.availableDates])];fillRpcSelect($('rpc-usage-date'),dates,summary.utcDate);populateRpcMethods();$('rpc-usage-empty').textContent='No telemetry recorded for this UTC day.';renderRpcUsage()}catch(error){$('rpc-usage-empty').textContent=error?.message||'RPC usage unavailable';$('rpc-usage-period').textContent='Telemetry unavailable'}}
function setUpdateModal(open){$('update-modal').hidden=!open;$('update-modal').setAttribute('aria-hidden',String(!open))}
function renderUpdateState(result,error=null){S.availableUpdate=result||null;const available=Boolean(result?.updateAvailable);$('update-btn').classList.toggle('update-available',available);$('update-btn').title=available?`Update available: v${result.latestVersion}`:error?'Update check failed':'Check for updates';$('update-current-version').textContent=`v${result?.currentVersion||S.appVersion||'—'}`;$('update-latest-version').textContent=result?.latestVersion?`v${result.latestVersion}`:error?'Unavailable':'Checking…';$('update-confirm-btn').disabled=!available||!result?.installSupported;$('update-confirm-btn').textContent=available?`Update to v${result.latestVersion}`:'Update';$('update-message').textContent=error?`Update check failed: ${error?.message||String(error)}`:available?(result.installSupported?'A newer official Fleet Rental Bot 2 release is available. The download will be SHA-256 verified before restart.':'A newer official release is available. Automatic installation is available from the packaged Windows portable app.'):'Fleet Rental Bot 2 is already up to date.'}
async function checkForUpdates(openModal=false){if(openModal){setUpdateModal(true);$('update-latest-version').textContent='Checking…';$('update-message').textContent='Checking GitHub for the latest official release…';$('update-confirm-btn').disabled=true}if(S.updateCheckInFlight)return;S.updateCheckInFlight=true;try{renderUpdateState(await window.fleetRentalBot.checkForUpdates())}catch(error){renderUpdateState(null,error)}finally{S.updateCheckInFlight=false}}
async function installUpdate(){if(!S.availableUpdate?.updateAvailable||!S.availableUpdate.installSupported)return;$('update-confirm-btn').disabled=true;$('update-cancel-btn').disabled=true;$('update-close-btn').disabled=true;$('update-message').textContent=`Downloading and verifying Fleet Rental Bot 2 v${S.availableUpdate.latestVersion}…`;try{await window.fleetRentalBot.downloadUpdateAndRestart()}catch(error){$('update-message').textContent=`Update failed: ${error?.message||String(error)}`;$('update-cancel-btn').disabled=false;$('update-close-btn').disabled=false;$('update-confirm-btn').disabled=false}}
function showAephiaGate(state={status:'missing',message:'First, enter your Aephia API key.'}){const gate=$('aephia-access-gate'),shell=$('app-shell'),status=$('aephia-unlock-status');gate.hidden=false;shell.inert=true;shell.setAttribute('aria-hidden','true');status.textContent=state.message||'First, enter your Aephia API key.';status.className=`access-status ${state.status==='valid'?'ok':state.status==='checking'?'':'error'}`;$('aephia-unlock-submit').disabled=state.status==='checking'}
function hideAephiaGate(){const gate=$('aephia-access-gate'),shell=$('app-shell');gate.hidden=true;shell.inert=false;shell.setAttribute('aria-hidden','false')}
function renderSenderSettings(settings) {
  $('settings-use-helius-sender').checked = settings.useHeliusSender;
  $('settings-transaction-priority-fee').value = settings.transactionPriorityFeeMicroLamports;
  $('settings-sender-max-tip').value = settings.senderMaxTipSol;
  $('settings-helius-sender-tip').value = settings.heliusSenderTipSol;
  $('settings-bonus-transaction-priority-fee').value = settings.bonusSender.transactionPriorityFeeMicroLamports;
  updateSenderTipVisibility();
}
function updateSenderTipVisibility() {
  const standardTip = $('settings-helius-sender-tip');
  standardTip.disabled = !$('settings-use-helius-sender').checked;
  standardTip.closest('label').hidden = standardTip.disabled;
}
$('settings-use-helius-sender').onchange = updateSenderTipVisibility;
function readSenderSettings(previous) {
  const useHeliusSender = $('settings-use-helius-sender').checked;
  return {
    useHeliusSender,
    senderMaxTipSol: Number($('settings-sender-max-tip').value),
    transactionPriorityFeeMicroLamports: Number($('settings-transaction-priority-fee').value),
    heliusSenderTipSol: useHeliusSender ? Number($('settings-helius-sender-tip').value) : previous.heliusSenderTipSol,
    bonusSender: { transactionPriorityFeeMicroLamports: Number($('settings-bonus-transaction-priority-fee').value) },
  };
}
function resetHeliusKey(status) {
  const input = $('settings-helius-key');
  input.value = '';
  input.placeholder = status?.heliusApiKey ? 'Stored securely — enter a new key to replace' : 'Use Helius RPC key';
  $('clear-helius-row').hidden = !status?.heliusApiKey;
  $('clear-helius-key').checked = false;
}
let senderCheck = 0;
function showSenderAccess(status) {
  const box = $('sender-access');
  box.className = status === 'authorized' ? 'funding-ready' : 'check-error';
  box.textContent = ({
    authorized: 'Helius Sender authorized',
    missing: 'Helius Sender needs a project API key.',
    unauthorized: 'Helius Sender rejected access. Check the Helius RPC URL key or fallback key.',
    unavailable: 'Could not verify Helius Sender access. Check your connection.'
  })[status];
}
window.fleetRentalBot.onSenderUnauthorized(() => {
  senderCheck++;
  showSenderAccess('unauthorized');
});
async function checkSenderAccess() {
  const request = ++senderCheck;
  $('sender-access').className = '';
  $('sender-access').textContent = 'Checking Helius Sender…';
  const status = await window.fleetRentalBot.checkSender().catch(() => 'unavailable');
  if (request === senderCheck) showSenderAccess(status);
}
async function bootUnlocked(b){if(S.unlocked){hideAephiaGate();return}const[w,s,cached]=await Promise.all([window.fleetRentalBot.loadWatchlist(),window.fleetRentalBot.loadSettings(),window.fleetRentalBot.loadCachedWatchlist()]);S.document=w.document;S.columns=w.columns;S.settings=s;S.live=new Map(cached.map(x=>[x.id,x]));S.appVersion=b.version;S.unlocked=true;hideAephiaGate();$('version').textContent=`v${b.version}`;$('mode').textContent=s.useHeliusSender?'LCFS READY':'MONITORING';$('settings-api-key').value='';$('settings-api-key').placeholder=s.secureSettingsStatus?.aephiaApiKey?'Stored securely — enter a new value to replace':'Enter Aephia API key';$('aephia-key-status').textContent='Valid and stored securely';$('settings-hot-wallet-secret').value='';$('settings-hot-wallet-secret').placeholder=s.secureSettingsStatus?.hotWalletSecret?'Stored securely — enter a new value to replace':'Enter hot wallet secret';$('hot-wallet-secret-status').textContent=s.secureSettingsStatus?.hotWalletSecret?'Stored securely':'No wallet stored';$('remove-hot-wallet').disabled=!s.secureSettingsStatus?.hotWalletSecret;$('settings-profile').value=s.playerProfile||'';$('settings-rpc').value=s.rpcUrl;$('settings-warm-up-addresses').value=(s.warmUpAddresses||[]).join(', ');$('settings-rpc-rate').value=s.rpcRequestsPerSecond;resetHeliusKey(s.secureSettingsStatus);renderSenderSettings(s);applySnipperSetting(s);void checkSenderAccess();$('settings-lcfs-lead-time').value=s.lcfsLeadTimeSeconds;applySensitiveVisibility();renderHotWalletAddress();void loadLimiterStatus();void loadPlayerFaction();columns();render();void refreshLcfsOutcomes();scheduleCountdownRender();void refreshFunding();void scheduleHistoryRefresh();void checkForUpdates();if(S.document.entries.length)void refresh().catch(e=>{$('save-state').textContent=e.message||'Refresh unavailable';void scheduleCachedRefreshes()});else void scheduleCachedRefreshes()}
async function boot(){const b=await window.fleetRentalBot.getBootstrap();S.appVersion=b.version;$('version').textContent=`v${b.version}`;showAephiaGate({status:'checking',message:'Checking stored Aephia access…'});const access=await window.fleetRentalBot.getAephiaAccessStatus();if(access.status==='valid')await bootUnlocked(b);else showAephiaGate(access)}
$('aephia-unlock-form').onsubmit=async event=>{event.preventDefault();const key=$('aephia-unlock-key').value.trim();showAephiaGate({status:'checking',message:'Verifying Aephia API key…'});try{const access=await window.fleetRentalBot.verifyAephiaApiKey(key);if(access.status==='valid'){$('aephia-unlock-key').value='';await bootUnlocked(await window.fleetRentalBot.getBootstrap())}else showAephiaGate(access)}catch(error){showAephiaGate({status:'temporary_error',message:error?.message||'Aephia verification failed. Retry.'})}};window.fleetRentalBot.onAephiaAccessStatus?.(access=>{if(access.status==='valid'&&S.unlocked)hideAephiaGate();else if(['missing','invalid','temporary_error'].includes(access.status))showAephiaGate(access)});$('hide-sensitive-data').onchange=e=>{S.rpcUrlHidden=e.target.checked;applySensitiveVisibility()};$('remove-hot-wallet').onclick=async()=>{if(!confirm('Remove the securely stored hot wallet from this instance?'))return;const result=await window.fleetRentalBot.removeHotWallet();S.settings={...S.settings,hotWalletAddress:'',secureSettingsStatus:{...S.settings.secureSettingsStatus,...result.secureSettingsStatus}};$('settings-hot-wallet-secret').value='';$('settings-hot-wallet-secret').placeholder='Enter hot wallet secret';$('hot-wallet-secret-status').textContent='No wallet stored';$('remove-hot-wallet').disabled=true;renderHotWalletAddress();applySensitiveVisibility();renderBonusStrategy()};$('add-rule-row-btn').onclick=addRow;$('sidebar-toggle').onclick=()=>{const collapsed=$('app-shell').classList.toggle('nav-collapsed');$('sidebar-toggle').textContent=collapsed?'>':'<';$('sidebar-toggle').setAttribute('aria-label',collapsed?'Expand sidebar':'Collapse sidebar')};$('open-settings').onclick=async()=>{setDrawer(true);await loadLimiterStatus()};$('close-settings').onclick=()=>setDrawer(false);$('settings-overlay').onclick=e=>{if(e.target===$('settings-overlay'))setDrawer(false)};$('open-rpc-usage').onclick=()=>{$('rpc-usage-modal').hidden=false;void loadRpcUsage()};$('close-rpc-usage').onclick=()=>$('rpc-usage-modal').hidden=true;$('rpc-usage-modal').onclick=e=>{if(e.target===$('rpc-usage-modal'))$('rpc-usage-modal').hidden=true};$('rpc-usage-date').onchange=()=>void loadRpcUsage($('rpc-usage-date').value);$('rpc-usage-instance').onchange=()=>{populateRpcMethods();renderRpcUsage()};$('rpc-usage-method').onchange=renderRpcUsage;$('settings-form').onsubmit=async ev=>{ev.preventDefault();$('settings-save-state').textContent='Saving…';const nextSettings={...S.settings,version:1,heliusApiKey:$('settings-helius-key').value.trim(),clearHeliusApiKey:$('clear-helius-key').checked,aephiaApiKey:$('settings-api-key').value.trim(),hotWalletSecret:$('settings-hot-wallet-secret').value.trim(),playerProfile:$('settings-profile').value.trim(),challengerProfileAddress:$('settings-profile').value.trim(),useRpcLimiter:false,rpcUrl:$('settings-rpc').value.trim(),warmUpAddresses:$('settings-warm-up-addresses').value,rpcRequestsPerSecond:Number($('settings-rpc-rate').value),refreshIntervalSeconds:60,...readSenderSettings(S.settings),lcfsLeadTimeSeconds:Number($('settings-lcfs-lead-time').value)};try{const result=await window.fleetRentalBot.saveSettings({...nextSettings,rpcFallback1:$('settings-rpc-fallback1').value,rpcFallback2:$('settings-rpc-fallback2').value,rpcFallback1Clear:$('clear-rpc-fallback1').checked,rpcFallback2Clear:$('clear-rpc-fallback2').checked});for(const i of [1,2]){$('settings-rpc-fallback'+i).value='';$('clear-rpc-fallback'+i).checked=false}resetHeliusKey(result.secureSettingsStatus);S.settings={...nextSettings,heliusApiKey:'',clearHeliusApiKey:false,aephiaApiKey:'',hotWalletSecret:'',hotWalletAddress:result.hotWalletAddress,secureSettingsStatus:result.secureSettingsStatus};$('settings-hot-wallet-secret').value='';$('settings-hot-wallet-secret').placeholder=result.secureSettingsStatus?.hotWalletSecret?'Stored securely — enter a new value to replace':'Enter hot wallet secret';$('hot-wallet-secret-status').textContent=result.secureSettingsStatus?.hotWalletSecret?'Stored securely':'No wallet stored';$('remove-hot-wallet').disabled=!result.secureSettingsStatus?.hotWalletSecret;renderHotWalletAddress();applySensitiveVisibility();$('mode').textContent=S.settings.useHeliusSender?'LCFS READY':'MONITORING';$('settings-save-state').textContent='Saved';for(const timer of S.timers.values())clearTimeout(timer);S.timers.clear();setDrawer(false);applySnipperSetting(S.settings);void checkSenderAccess();if(!$('bonus-panel').hidden)void showBonusStrategy();if(!$('earnings-panel').hidden)void showAtlasEarnings(true,true);await Promise.all([loadPlayerFaction(),refresh(),loadLimiterStatus()])}catch(e){$('settings-save-state').textContent=e.message||'Save failed'}};$('review-close').onclick=$('review-done').onclick=()=>$('review-dialog').close();$('simulate-button').onclick=simulate;$('update-btn').onclick=()=>void checkForUpdates(true);$('update-close-btn').onclick=$('update-cancel-btn').onclick=()=>setUpdateModal(false);$('update-modal').onclick=event=>{if(event.target===$('update-modal'))setUpdateModal(false)};$('update-confirm-btn').onclick=()=>void installUpdate();window.fleetRentalBot.onUpdateProgress?.(progress=>{if(progress?.message)$('update-message').textContent=progress.message});function renderLcfsOutcomes(){const note=$('lcfs-outcome-note');if(!note)return;const lines=RulesDisplay.lcfsOutcomeLines(S.document?.entries||[],S.lcfsAttempts||[],S.live,Date.now());note.textContent=lines.join('\n');note.hidden=lines.length===0}
async function refreshLcfsOutcomes(){try{S.lcfsAttempts=await window.fleetRentalBot.getLcfsState()}catch{S.lcfsAttempts=[]}renderLcfsOutcomes()}
window.fleetRentalBot.onLcfsStatus?.(event=>{$('save-state').textContent=`LCFS ${event.status}: ${event.detail}`;void refreshLcfsOutcomes()});boot().catch(e=>{$('mode').textContent='STARTUP ERROR';$('mode').title=e.message});
$('rental-rules-body').addEventListener('focusout',()=>setTimeout(()=>{if(S.renderPending)render()},0));

const mainPanels = {
  'open-reservations': 'reservations-panel',
  'open-bonus': 'bonus-panel',
  'open-snipper': 'snipper-panel',
  'open-history': 'history-panel',
  'open-earnings': 'earnings-panel',
};
let activeNav = null;
let historyLoading = false;
let earningsLoading = false;

function selectMainPanel(buttonId) {
  const repeat = activeNav === buttonId;
  activeNav = buttonId;
  for (const [id, panel] of Object.entries(mainPanels)) {
    const selected = id === buttonId;
    $(id).classList.toggle('active', selected);
    $(panel).hidden = !selected;
  }
  const repeatColumns = repeat && (buttonId === 'open-history' ? 'history-columns'
    : buttonId === 'open-bonus' ? 'bonus-columns'
    : buttonId === 'open-reservations' ? 'reservation-columns' : null);
  for (const section of ['reservation-columns', 'history-columns', 'bonus-columns']) {
    $(section).hidden = section === repeatColumns ? !$(section).hidden : true;
  }
}

async function showRentalHistory(refresh = true) {
  if (historyLoading) return;
  historyLoading = true;
  $('refresh-history').disabled = true;
  $('history-status').textContent = 'Loading confirmed rental history…';
  try {
    const result = await window.fleetRentalBot.loadRentalHistory(refresh);
    S.historyRows = result.rows;
    renderHistory();
    $('history-status').textContent = result.error ? `Refresh failed; showing saved history. ${result.error}`
      : !result.configured ? 'Configure a Player Profile in Settings.'
      : result.rows.length ? `${result.rows.length} recorded rentals · observed accounts + accepted transactions`
      : 'No confirmed rentals found in available history.';
  } catch (error) { $('history-status').textContent = error.message || 'History unavailable'; }
  finally { historyLoading = false; $('refresh-history').disabled = false; }
}

function heldTime(ms) {
  if (ms == null) return '—';
  let remaining = Math.floor(ms / 1000);
  const parts = [];
  for (const [seconds, unit] of [[86400, 'd'], [3600, 'h'], [60, 'm'], [1, 's']]) {
    const count = Math.floor(remaining / seconds);
    if (count) parts.push(`${count}${unit}`);
    remaining %= seconds;
  }
  return parts.slice(0, 2).join(' ') || '0s';
}

function renderAtlasEarnings(report) {
  const percent = value => value == null ? '—' : `${n(value)}%`;
  const bid = value => value?.currency ? `${n(value.amount)} ${value.currency}` : n(value?.amount);
  $('earnings-total').textContent = report.totalBonusAtlas == null ? '—' : `${n(report.totalBonusAtlas)} ATLAS`;
  $('earnings-apr').textContent = percent(report.aprPct);
  const body = $('earnings-body');
  body.replaceChildren();
  for (const row of report.rows) {
    const tr = el('tr', null, 'earnings-row');
    const fleet = el('td');
    const name = row.fleetName || `${row.contract.slice(0, 6)}…${row.contract.slice(-4)}`;
    const link = el('button', name, 'earnings-transaction');
    link.type = 'button';
    link.title = `${row.contract} · Open outbid transaction`;
    link.setAttribute('aria-label', `Open outbid transaction for ${name}`);
    const open = () => window.fleetRentalBot.openHistoryTransaction(row.signature)
      .catch(() => { $('earnings-status').textContent = 'Could not open the transaction.'; });
    link.onclick = open;
    tr.onclick = event => { if (event.target !== link) void open(); };
    fleet.append(link);
    const outbid = el('td', RulesDisplay.utc(row.outbidAtMs).replace(/ UTC$/, ''));
    const held = el('td', heldTime(row.heldMs));
    if (row.heldMs == null) held.title = 'The original reservation time could not be matched.';
    const locked = el('td', n(row.atlasLocked));
    locked.title = 'Rent escrow plus ATLAS bid principal. Any Points bid is kept separate.';
    const myBid = el('td', bid(row.myBid));
    const challengerBid = el('td', bid(row.challengerBid));
    const bonus = el('td', n(row.bonusAtlas));
    bonus.title = row.bonusAtlas == null ? 'An ATLAS bonus could not be verified from this transaction.' : 'Confirmed bonus in ATLAS.';
    const fees = el('td', n(row.solFeesAtlas));
    fees.title = row.bidCostSol == null ? 'The original bid fee could not be verified.'
      : `${n(row.bidCostSol, 9)} SOL · ${row.solFeesAtlas == null ? 'Aephia historical exchange rate unavailable.' : 'Converted using the last Aephia prices on the prior UTC day.'}`;
    const net = el('td', n(row.netProfitAtlas));
    net.title = 'Bonus earned minus the ATLAS equivalent of the fees paid to place the bid.';
    const apr = el('td', percent(row.aprPct));
    if (row.aprPct == null) apr.title = 'APR requires a verified bonus, priced bid fees, locked ATLAS, and a positive holding time.';
    if (row.walletOnly) fleet.title = 'Attributed through a resolved wallet for this profile.';
    tr.append(fleet, outbid, held, locked, myBid, challengerBid, bonus, fees, net, apr);
    body.append(tr);
  }
  const claims = $('claim-history-body');
  claims.replaceChildren();
  $('claim-history-table').hidden = !report.claims.length;
  $('claim-history-status').textContent = report.claims.length
    ? 'Confirmed withdrawals for this profile include refunds and bonuses.'
    : report.error ? 'Claim history refresh incomplete.' : 'No confirmed claims in available history.';
  for (const claim of report.claims) {
    const row = el('tr');
    const wallet = el('td', claim.walletLabel);
    wallet.title = claim.borrower;
    const transaction = el('td');
    const link = el('button', 'View on Solscan', 'earnings-transaction');
    link.type = 'button';
    link.title = claim.signature;
    link.onclick = () => window.fleetRentalBot.openHistoryTransaction(claim.signature)
      .catch(() => { $('claim-history-status').textContent = 'Could not open the transaction.'; });
    transaction.append(link);
    row.append(el('td', RulesDisplay.utc(claim.at).replace(/ UTC$/, '')),
      el('td', claim.amount < 0.005 ? '<0.01' : n(claim.amount)), wallet, transaction);
    claims.append(row);
  }
  const counts = `${report.rows.length} outbid · ${report.verifiedCount} verified bonuses · ${report.aprCount} with APR`;
  $('earnings-status').textContent = !report.configured ? 'Configure a Player Profile in Settings.'
    : report.error ? `Refresh incomplete. Showing saved evidence. ${counts}.`
    : report.rows.length ? counts : 'No confirmed outbid reservations found in available history.';
}

let claimsNeedRefresh = false;
async function showAtlasEarnings(refresh = true, showSavedFirst = false, checkBalance = true) {
  if (checkBalance) void updateClaim();
  if (earningsLoading) return;
  earningsLoading = true;
  const profile = S.settings?.playerProfile;
  $('refresh-earnings').disabled = true;
  try {
    if (showSavedFirst) {
      const saved = await window.fleetRentalBot.loadAtlasEarnings(false);
      if (S.settings?.playerProfile !== profile) return;
      renderAtlasEarnings(saved);
    }
    if (refresh) {
      $('earnings-status').textContent = 'Refreshing earnings from available chain history…';
      const report = await window.fleetRentalBot.loadAtlasEarnings(true);
      if (S.settings?.playerProfile === profile) renderAtlasEarnings(report);
    }
  } catch (error) {
    $('earnings-status').textContent = 'Earnings are unavailable.';
    $('claim-history-status').textContent = 'Could not refresh claim history.';
  } finally {
    earningsLoading = false;
    $('refresh-earnings').disabled = false;
    if (S.settings?.playerProfile !== profile && !$('earnings-panel').hidden) void showAtlasEarnings(true, true);
    else if (claimsNeedRefresh) {
      claimsNeedRefresh = false;
      void showAtlasEarnings(true, false, false);
    }
  }
}

$('open-history').onclick = () => {
  selectMainPanel('open-history');
  renderHistoryColumns();
  void showRentalHistory();
};
$('refresh-history').onclick = () => void showRentalHistory('full');
$('open-reservations').onclick = () => { selectMainPanel('open-reservations'); render(); };
let claimBusy = false;
let claimTimer;
async function updateClaim(submit = false, checks = 6) {
  if (claimBusy) return;
  claimBusy = true;
  clearTimeout(claimTimer);
  const button = $('claim-atlas');
  const status = $('claim-status');
  const amount = $('claim-balance');
  button.disabled = true;
  status.textContent = submit ? 'Checking claim…' : 'Checking balance…';
  amount.textContent = '—';
  try {
    const api = window.fleetRentalBot;
    const action = submit ? await api.claimAtlas() : null;
    const result = await api.loadClaimBalance();
    if (result.units != null) {
      amount.textContent = Number(result.units) < 500000 && result.units !== '0'
        ? '<0.01 ATLAS' : n(Number(result.units) / 1e8) + ' ATLAS';
      button.disabled = result.units === '0' || !!result.pending;
    }
    const message = result.message || action?.message || '';
    status.textContent = message;
    const signature = result.signature || action?.signature;
    if (signature) {
      const link = el('button', 'View transaction', 'earnings-transaction');
      link.type = 'button';
      link.onclick = () => api.openHistoryTransaction(signature);
      status.append(' ', link);
    }
    if (result.confirmed || action?.confirmed) {
      if (earningsLoading) claimsNeedRefresh = true;
      else void showAtlasEarnings(true, false, false);
    }
    if (result.pending && checks > 0) claimTimer = setTimeout(() => {
      if (!$('earnings-panel').hidden) void updateClaim(false, checks - 1);
    }, 2500);
  } catch {
    status.textContent = 'Claim status unavailable. Refresh earnings to check again.';
  } finally { claimBusy = false; }
}
$('claim-atlas').onclick = () => void updateClaim(true);

$('open-earnings').onclick = () => { selectMainPanel('open-earnings'); void showAtlasEarnings(true, true); };
$('refresh-earnings').onclick = () => void showAtlasEarnings();

async function scheduleHistoryRefresh() {
  if ($('earnings-panel').hidden) await showRentalHistory();
  else await showAtlasEarnings();
  setTimeout(() => void scheduleHistoryRefresh(), 15 * 60_000);
}

const historyColumnDefinitions=[['fleetName','Fleet / Contract'],['start','Started (UTC)'],['end','Ends (UTC)'],['status','Status'],['walletLabel','Rented by'],['allIn','All-in/d (ATLAS)'],['rentTotal','Rent total (ATLAS)'],['bid','Winning bid'],['currency','Currency'],['points','Points'],['signature','Transaction'],['pointsSignature','Reward transaction']];
function historyColumns(){let stored;try{stored=JSON.parse(localStorage.getItem('rental-history-columns'));}catch{}return Array.isArray(stored)?historyColumnDefinitions.filter(([id])=>stored.includes(id)||(id==='allIn'&&stored.includes('rate'))):historyColumnDefinitions.filter(([id])=>id!=='rentTotal');}
function renderHistoryColumns(){const box=$('history-column-options');box.replaceChildren();for(const [id,label] of historyColumnDefinitions){const l=el('label'),x=input('checkbox');x.checked=historyColumns().some(([key])=>key===id);x.onchange=()=>{const selected=new Set(historyColumns().map(([key])=>key));x.checked?selected.add(id):selected.delete(id);localStorage.setItem('rental-history-columns',JSON.stringify([...selected]));renderHistory();};l.append(x,document.createTextNode(label));box.append(l);}}
function renderHistory(){const columns=historyColumns(),head=$('history-head'),body=$('history-body');head.replaceChildren(...columns.map(([,label])=>el('th',label)));body.replaceChildren();for(const row of S.historyRows||[]){const tr=el('tr');tr.className=RulesDisplay.historyClass(row.status);for(const [id] of columns){const td=el('td');if(id==='fleetName'){const button=el('button',row.fleetName);button.onclick=()=>window.fleetRentalBot.openHistoryAccount(row.contract).catch(e=>{$('history-status').textContent=e.message;});td.append(button);}else if((id==='signature'||id==='pointsSignature')&&row[id]){const button=el('button','View transaction');button.onclick=()=>window.fleetRentalBot.openHistoryTransaction(row[id]).catch(e=>{$('history-status').textContent=e.message;});td.append(button);}else if(id==='start'||id==='end'){td.textContent=RulesDisplay.utc(row[id]);if(row.startEstimated)td.title='Approximate: transaction block time plus requested duration';}else if(id==='currency'){td.textContent=RulesDisplay.historyCurrency(row);if(td.textContent==='Points*')td.title='Assumed Points: zero Points and zero ATLAS have identical recorded bid amounts.';}else if(id==='allIn'){td.textContent=n(RulesDisplay.historyAllIn(row));td.title='Scheduled rent plus ATLAS winning bid per day. Points bids are not converted to ATLAS.';}else if(id==='points'){td.textContent=Number.isFinite(row.pointsEarned)?n(row.pointsEarned):'—';td.title='Verified earned points only; unavailable historical rewards are not estimated.';}else {td.textContent=['rate','rentTotal','bid'].includes(id)?n(row[id]):row[id]||'—';if(id==='currency'&&row.currency==='Unknown')td.title='Both on-chain bid amounts are zero; the selected currency was not recorded.';if(id==='status')td.className='history-status-cell';}tr.append(td);}body.append(tr);}}

let bonusStrategy = null;
let latestBonusStatus = null;
let bonusLoading = null;
let bonusSaving = false;
let bonusError = '';
let bonusMarket = null;
let bonusMarketRequest = null;
let bonusMarketTimer = null;
let bonusDemandRequest = null;
let bonusDemandError = '';

let bonusSort = { column: 'duration', direction: 'ascending' };

function compareBonusValues(a, b, direction) {
  if (a == null) return b == null ? 0 : 1;
  if (b == null) return -1;
  const order = typeof a === 'string' ? a.localeCompare(b) : Number(a) - Number(b);
  return direction === 'descending' ? -order : order;
}

function activeBonusListings(market, configuration, report, includeHidden = false) {
  const armed = new Set(configuration.rules.filter(rule => rule.fcfs).map(rule => rule.contractAddress));
  const now = Date.now();
  const listings = new Map((market?.rows ?? []).map(row => [row.contractAddress, row]));
  for (const contract of armed) {
    const saved = market?.observations?.[contract];
    const live = report?.rows[contract];
    const latest = live?.demand && (!saved || live.checkedAtMs >= saved.checkedAtMs) ? live : saved;
    if (latest?.faction && latest.faction === market?.faction && latest.checkedAtMs >= market.fetchedAtMs) {
      listings.set(contract, latest);
    }
  }
  return [...listings.values()].map(listing => {
    const check = armed.has(listing.contractAddress) ? report?.rows[listing.contractAddress] : null;
    const live = check?.endsAtMs === listing.endsAtMs ? check : null;
    const latest = live?.checkedAtMs >= market.fetchedAtMs ? live : null;
    return {
      listing, check, outcome: live ?? (check?.endsAtMs === undefined ? check : null),
      position: latest?.position ?? listing.position,
      quote: latest, rate: latest?.rate ?? listing.rate,
      ends: listing.endsAtMs,
    };
  }).filter(({ listing, rate, ends }) => ends > now
    && (includeHidden || rate >= configuration.minimumRateAtlasPerDay || armed.has(listing.contractAddress)));
}

function renderBonusStrategy(force = false) {
  const panel = $('bonus-panel');
  const search = $('bonus-search');
  if (panel.hidden || (!force && document.activeElement !== search && panel.contains(document.activeElement) && document.activeElement?.tagName === 'INPUT')) return;
  const profile = S.settings?.playerProfile || '';
  const configured = bonusStrategy?.profile === profile;
  const configuration = configured ? bonusStrategy.configuration : null;
  const filter = $('bonus-min-rate');
  filter.value = configuration?.minimumRateAtlasPerDay ?? '';
  filter.disabled = !configuration || !profile || bonusSaving;
  const body = $('bonus-body');
  body.replaceChildren();
  const report = latestBonusStatus?.profile === profile ? latestBonusStatus : null;
  const note = $('bonus-status');
  note.textContent = bonusError || (bonusSaving ? 'Saving…' : report?.message) || '';
  note.classList.toggle('error', Boolean(bonusError));
  const scan = bonusMarket?.profile === profile && bonusMarket.rpcUrl === S.settings?.rpcUrl
    && bonusMarket.walletAddress === S.settings?.hotWalletAddress ? bonusMarket : null;
  const market = scan?.report;
  const marketNote = $('bonus-market-status');
  const scanning = bonusMarketRequest?.profile === profile && bonusMarketRequest.rpcUrl === S.settings?.rpcUrl
    && bonusMarketRequest.walletAddress === S.settings?.hotWalletAddress;
  $('bonus-scan').disabled = scanning;
  marketNote.textContent = scanning ? 'Scanning SRSLY market…' : '';
  if (!configuration) {
    note.textContent ||= 'Loading Bonus Strategy…';
    return;
  }
  const rules = new Map(configuration.rules.map(rule => [rule.contractAddress, rule]));
  const watched = new Map((S.document?.entries ?? []).map(entry => [entry.contractAddress, entry]));
  const demandRun = bonusDemandRequest?.profile === profile && bonusDemandRequest.rpcUrl === S.settings?.rpcUrl
    && bonusDemandRequest.walletAddress === S.settings?.hotWalletAddress ? bonusDemandRequest : null;
  const listings = activeBonusListings(market, configuration, report);
  const query = search.value.trim().toLowerCase();
  const rows = listings.map(({ listing, check, outcome, position, quote, rate, ends }) => {
    const { contractAddress } = listing;
    const entry = watched.get(contractAddress);
    const result = entry && S.live.get(entry.id);
    const snapshot = result?.ok && result.row.entry.contractAddress === contractAddress ? result.row.snapshot : null;
    const rule = rules.get(contractAddress) ?? { contractAddress, fcfs: false, maximumBidAtlas: 0 };
    const duration = quote?.minimumSeconds ?? listing.minimumSeconds;
    const nextBid = quote?.bidAtlas ?? listing.bidAtlas;
    const estimate = nextBid == null || rate == null || duration == null ? null : nextBid + rate * duration / 86400;
    const legacyOrphan = rule.fcfs && !entry && !rule.market;
    const paused = rule.fcfs && entry?.enabled === false ? 'Fleet paused'
      : rule.fcfs && entry?.canSafelyOperate === false ? 'Fleet marked unsafe'
      : legacyOrphan ? 'Enable FCFS here to resume' : null;
    const positionLabel = position === 'ours' ? 'Our bid is holding'
      : position === 'other' ? 'Other bid is holding' : 'Reservation available';
    const fcfsDetail = paused || !outcome?.detail || [positionLabel, 'Our bid is holding'].includes(outcome.detail)
      ? null : outcome.detail;
    const saved = scan.demand.get(contractAddress);
    const proof = saved?.revision === listing.demand?.revision ? saved?.diagnostic : null;
    const periods = proof?.outbids ?? [];
    const count = periods.reduce((sum, period) => sum + period.count, 0);
    const pending = !proof && demandRun?.pending.has(contractAddress);
    return {
      contractAddress, rule, position, outcome, fcfsDetail, nextCheckAtMs: paused ? null : check?.nextCheckAtMs,
      name: snapshot?.fleetName || listing?.fleetName || entry?.label || contractAddress,
      rate, ends, duration, openingBid: rate, nextBid, requiredAtlas: quote?.requiredAtlas ?? estimate,
      maximumBidAtlas: rule.maximumBidAtlas, fcfsEnabled: rule.fcfs && !legacyOrphan, detail: paused ?? positionLabel, pending, proof,
      avgOutbid: count ? periods.reduce((sum, period) => sum + period.total, 0) / count : null,
      maxOutbid: count ? Math.max(...periods.map(period => period.maximum)) : null,
      sample: periods.length ? `${count} ATLAS outbid${count === 1 ? '' : 's'} · Outbids in ${periods.filter(p => p.count).length} of ${periods.length} completed periods.${proof.historyPartial ? ' Older history incomplete.' : ''}` : '',
      wallets: proof?.status === 'verified' ? proof.wallets : null,
    };
  }).filter(row => row.name.toLowerCase().includes(query));
  const completed = rows.filter(row => row.proof).length;
  if (!scanning && market?.fetchedAtMs != null) {
    marketNote.textContent = [market.error, `${query ? rows.length + " of " + listings.length : rows.length} ${market.faction} fleets shown`,
      `Market scanned ${RulesDisplay.utc(market.fetchedAtMs)}`].filter(Boolean).join(' · ');
  } else if (market?.error) marketNote.textContent = market.error;
  $('bonus-demand-status').textContent = bonusDemandError || (demandRun
    ? `Checking demand · ${demandRun.checked}/${demandRun.total}`
    : completed ? `${completed}/${rows.length} fleets with demand diagnostics` : '');
  const { column, direction } = bonusSort;
  rows.sort((a, b) => compareBonusValues(a[column], b[column], direction)
    || compareBonusValues(a.duration, b.duration)
    || compareBonusValues(a.rate, b.rate, 'descending')
    || a.name.localeCompare(b.name));
  for (const { contractAddress, rule, position, outcome, fcfsDetail, nextCheckAtMs, name, rate, duration, ends,
    openingBid, nextBid, requiredAtlas, maximumBidAtlas, fcfsEnabled, detail, pending, proof, avgOutbid, maxOutbid, sample } of rows) {
    const tr = el('tr');
    const fleet = el('td', name);
    fleet.title = contractAddress;
    const opening = el('td', n(openingBid));
    opening.title = 'One day’s rate as the ATLAS premium, subject to the protocol minimum.';
    const required = el('td', n(requiredAtlas));
    required.title = 'Quoted premium plus prepaid rent for the minimum allowed duration.';
    const ending = el('td', heldTime(ends == null ? null : Math.max(0, ends - Date.now())));
    const capCell = el('td');
    const cap = input('number', maximumBidAtlas || '', 'maximumBidAtlas');
    cap.min = '0';
    cap.step = '0.00000001';
    cap.disabled = !profile || bonusSaving;
    cap.setAttribute('aria-label', `Max bid (ATLAS) for ${name}`);
    cap.onchange = () => {
      if (cap.reportValidity()) void saveBonusRule({ ...rule, maximumBidAtlas: Number(cap.value) });
    };
    capCell.append(cap);
    const fcfsCell = el('td');
    const fcfs = input('checkbox', '', 'fcfs');
    fcfs.checked = fcfsEnabled;
    fcfs.disabled = !profile || bonusSaving || (!fcfsEnabled && maximumBidAtlas <= 0);
    if (!fcfsEnabled && maximumBidAtlas <= 0) fcfs.title = 'Set a positive Max bid to enable FCFS.';
    fcfs.setAttribute('aria-label', `FCFS for ${name}`);
    fcfs.onchange = () => void saveBonusRule({ ...rule, fcfs: fcfs.checked, market: true });
    fcfsCell.append(fcfs);
    const status = el('td');
    status.append(el('div', detail, position === 'ours' && detail === 'Our bid is holding' ? 'funding-ready' : ''));
    if (outcome?.checkedAtMs) status.title = `Last FCFS check · ${RulesDisplay.utc(outcome.checkedAtMs)}`;
    if (fcfsDetail) status.append(el('small', fcfsDetail, outcome.status === 'warning' ? 'funding-unknown' : ''));
    if (nextCheckAtMs) {
      const remaining = nextCheckAtMs - Date.now();
      const next = el('small', remaining > 0 ? `Next FCFS check in ${heldTime(remaining)}` : 'FCFS check due');
      next.title = RulesDisplay.utc(nextCheckAtMs);
      status.append(next);
    }
    const demandCell = el('td', pending ? 'Loading…' : proof ? null : '—');
    if (proof) {
      const diagnostic = el('button', bonusDemandLabel(proof), 'bonus-demand-result');
      diagnostic.type = 'button';
      diagnostic.setAttribute('aria-label', `${diagnostic.textContent} · Last reservation for ${name}`);
      diagnostic.onclick = () => showBonusDemand(name, proof);
      demandCell.append(diagnostic);
    }
    const outbidCell = value => {
      const cell = el('td', (value == null ? '—' : n(value)) + (proof?.historyPartial ? '*' : ''));
      cell.title = sample || (pending ? 'Loading history…' : proof?.detail || 'No comparable outbids.');
      return cell;
    };
    tr.append(fleet, el('td', n(rate)), el('td', n(duration == null ? null : duration / 86400, 4)), opening,
      el('td', n(nextBid)), required, ending, capCell, fcfsCell, status, demandCell, outbidCell(avgOutbid), outbidCell(maxOutbid));
    bonusHeaders.forEach((header, index) => { tr.children[index].hidden = header.hidden; });
    body.append(tr);
  }
  if (!scanning && !rows.length && !note.textContent && market?.fetchedAtMs) {
    note.textContent = query && listings.length ? 'No fleet names match your search.'
      : 'No active rentals in this faction meet Min rate/d or have FCFS checked.';
  }
}

const bonusHead = $('bonus-head');
const bonusHeaders = Array.from(bonusHead.children);
function setupBonusColumns() {
  const key = 'bonus-strategy-hidden-columns';
  let hidden = [];
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(saved)) hidden = saved;
  } catch { /* Use all columns if preferences cannot be read. */ }
  const options = $('bonus-column-options');
  const ids = bonusHeaders.map(header => header.querySelector('button').dataset.bonusSort);
  if (ids.every(id => hidden.includes(id))) hidden = [];
  const checks = bonusHeaders.map((header, index) => {
    const label = el('label');
    const check = input('checkbox');
    header.hidden = hidden.includes(ids[index]);
    check.checked = !header.hidden;
    check.onchange = () => {
      header.hidden = !check.checked;
      const excluded = ids.filter((_, i) => bonusHeaders[i].hidden);
      try { localStorage.setItem(key, JSON.stringify(excluded)); } catch { /* Keep this session's selection. */ }
      protectLastColumn();
      renderBonusStrategy(true);
    };
    label.append(check, document.createTextNode(header.textContent.trim()));
    options.append(label);
    return check;
  });
  function protectLastColumn() {
    const onlyOne = checks.filter(check => check.checked).length === 1;
    for (const check of checks) check.disabled = onlyOne && check.checked;
  }
  protectLastColumn();
}
bonusHead.onclick = event => {
  const button = event.target.closest('[data-bonus-sort]');
  if (!button) return;
  const column = button.dataset.bonusSort;
  const direction = column === bonusSort.column
    ? (bonusSort.direction === 'ascending' ? 'descending' : 'ascending')
    : ['wallets', 'avgOutbid', 'maxOutbid'].includes(column) ? 'descending' : 'ascending';
  bonusSort = { column, direction };
  bonusHead.querySelector('[aria-sort]')?.removeAttribute('aria-sort');
  button.parentElement.setAttribute('aria-sort', direction);
  renderBonusStrategy();
};

async function scanBonusMarket(refresh = false) {
  if ($('bonus-panel').hidden) return;
  const { rpcUrl, playerProfile: profile = '', hotWalletAddress: walletAddress } = S.settings ?? {};
  const matches = scan => scan?.profile === profile && scan.rpcUrl === rpcUrl && scan.walletAddress === walletAddress;
  if (matches(bonusMarketRequest)) return;
  clearTimeout(bonusMarketTimer);
  const schedule = () => {
    bonusMarketTimer = setTimeout(() => void scanBonusMarket(), Math.max(1_000,
      (bonusMarket?.report.nextScanAtMs ?? Date.now() + 5 * 60_000) - Date.now()));
    void checkBonusDemand();
  };
  const cached = matches(bonusMarket) ? bonusMarket : null;
  if (!refresh && cached?.report.nextScanAtMs > Date.now()) {
    schedule();
    return;
  }
  const request = { rpcUrl, profile, walletAddress };
  const current = () => bonusMarketRequest === request && S.settings?.rpcUrl === rpcUrl
    && (S.settings?.playerProfile || '') === profile && S.settings?.hotWalletAddress === walletAddress;
  const display = report => {
    const previous = matches(bonusMarket) ? bonusMarket : null;
    const demand = new Map(previous?.demand);
    if (!report.error && report.fetchedAtMs !== previous?.report.fetchedAtMs) {
      for (const [contract, proof] of demand) {
        if (proof.diagnostic.historyPartial || !['verified', 'no-completed-period'].includes(proof.diagnostic.status)) demand.delete(contract);
      }
    }
    for (const [contract, proof] of Object.entries(report.proofs ?? {})) demand.set(contract, proof);
    bonusMarket = { ...request, report, demand };
  };
  bonusMarketRequest = request;
  renderBonusStrategy();
  try {
    if (!cached && !refresh) {
      const saved = await window.fleetRentalBot.loadBonusMarket(false, true);
      if (!current()) return;
      if (saved?.fetchedAtMs != null) {
        display(saved);
        if (saved.nextScanAtMs > Date.now()) return;
        renderBonusStrategy();
      }
    }
    const report = await window.fleetRentalBot.loadBonusMarket(refresh);
    if (!current()) return;
    display(report);
  } catch {
    if (current()) {
      display({ rows: [], ...(matches(bonusMarket) ? bonusMarket.report : null),
        nextScanAtMs: Date.now() + 5 * 60_000, error: 'Market scan interrupted. Use Scan market to retry.' });
    }
  } finally {
    if (bonusMarketRequest === request) {
      bonusMarketRequest = null;
      renderBonusStrategy();
      if (!$('bonus-panel').hidden) schedule();
    }
  }
}

function bonusDemandLabel(result) {
  if (result.status === 'verified') return `${result.wallets} wallet${result.wallets === 1 ? '' : 's'}`;
  return {
    'no-completed-period': 'No completed period',
    'incomplete-history': 'History incomplete',
    'rpc-error': 'RPC error',
    'state-unavailable': 'Rental state unavailable',
  }[result.status];
}

function showBonusDemand(fleetName, result) {
  const dialog = $('bonus-demand-dialog');
  $('bonus-demand-title').textContent = `Demand · ${fleetName}`;
  $('bonus-demand-detail').textContent = `${result.detail ?? bonusDemandLabel(result)} · ${result.transactionsScanned} transactions scanned`;
  const windowNote = $('bonus-demand-window');
  const close = $('bonus-demand-close-tx');
  const bids = $('bonus-demand-bids');
  const list = $('bonus-demand-bid-list');
  bids.hidden = close.hidden = windowNote.hidden = result.status !== 'verified';
  list.replaceChildren();
  if (result.status === 'verified') {
    const utc = seconds => RulesDisplay.utc(seconds * 1_000);
    windowNote.textContent = `Last completed reservation period · ${utc(result.start)} to ${utc(result.end)} (end exclusive). Rental closed ${utc(result.closedAt)}.`;
    close.onclick = () => void window.fleetRentalBot.openHistoryTransaction(result.closeSignature).catch(() => {});
    for (const bid of result.bids) {
      const row = el('tr');
      const tx = el('td');
      const link = el('button', 'Solscan');
      link.type = 'button';
      link.onclick = () => void window.fleetRentalBot.openHistoryTransaction(bid.signature).catch(() => {});
      tx.append(link);
      row.append(el('td', utc(bid.at)), el('td', bid.wallet), tx);
      list.append(row);
    }
    if (!result.bids.length) {
      const row = el('tr');
      const empty = el('td', 'No successful bids in this window.');
      empty.colSpan = 3;
      row.append(empty);
      list.append(row);
    }
  }
  dialog.showModal();
}

async function checkBonusDemand() {
  const scan = bonusMarket;
  if (!scan || $('bonus-panel').hidden || scan.report.error || bonusStrategy?.profile !== scan.profile
    || scan.rpcUrl !== S.settings?.rpcUrl || scan.profile !== S.settings?.playerProfile
    || scan.walletAddress !== S.settings?.hotWalletAddress) return;
  const { profile, rpcUrl, walletAddress } = scan;
  if (bonusDemandRequest?.profile === profile && bonusDemandRequest.rpcUrl === rpcUrl && bonusDemandRequest.walletAddress === walletAddress) {
    bonusDemandRequest.recheck = true;
    return;
  }
  const active = (includeHidden = false) => activeBonusListings(bonusMarket.report, bonusStrategy.configuration,
    latestBonusStatus?.profile === profile ? latestBonusStatus : null, includeHidden);
  const revisions = new Map(active().filter(({ listing }) => listing.demand
    && scan.demand.get(listing.contractAddress)?.revision !== listing.demand.revision)
    .map(({ listing }) => [listing.contractAddress, listing.demand.revision]));
  const pending = new Set(revisions.keys());
  const ids = [...pending];
  if (!ids.length) return;
  const request = { profile, rpcUrl, walletAddress, pending, checked: 0, total: ids.length, recheck: false };
  const current = () => bonusDemandRequest === request && rpcUrl === S.settings?.rpcUrl
    && profile === S.settings?.playerProfile && walletAddress === S.settings?.hotWalletAddress;
  bonusDemandRequest = request;
  bonusDemandError = '';
  renderBonusStrategy();
  try {
    const batchSize = Math.max(1, Math.min(4, Math.floor(S.settings?.rpcRequestsPerSecond ?? 4)));
    for (let i = 0; i < ids.length && current() && !$('bonus-panel').hidden; i += batchSize) {
      // A threshold edit can hide fleets while the previous batch is in flight.
      const visible = new Map(active().map(({ listing }) => [listing.contractAddress, listing.demand?.revision]));
      const batch = ids.slice(i, i + batchSize).filter(contract => {
        const revision = revisions.get(contract);
        if (visible.get(contract) === revision && bonusMarket.demand.get(contract)?.revision !== revision) return true;
        pending.delete(contract);
        request.total--;
        return false;
      });
      if (!batch.length) continue;
      const proofs = await window.fleetRentalBot.checkBonusDemand(profile, batch);
      if (!current()) return;
      const latest = new Map(active(true).map(({ listing }) => [listing.contractAddress, listing.demand?.revision]));
      for (const proof of proofs) {
        if (latest.get(proof.contract) === proof.revision && revisions.get(proof.contract) === proof.revision) {
          bonusMarket.demand.set(proof.contract, proof);
        }
      }
      for (const contract of batch) pending.delete(contract);
      request.checked += batch.length;
      renderBonusStrategy();
    }
  } catch {
    if (current()) bonusDemandError = 'Demand diagnostics interrupted. Use Scan market to retry.';
  } finally {
    if (bonusDemandRequest === request) {
      bonusDemandRequest = null;
      renderBonusStrategy();
      if (request.recheck) void checkBonusDemand();
    }
  }
}

async function showBonusStrategy() {
  const load = Symbol();
  bonusLoading = load;
  bonusError = '';
  renderBonusStrategy(true);
  try {
    const result = await window.fleetRentalBot.loadBonusStrategy();
    if (bonusLoading !== load || (S.settings?.playerProfile || '') !== result.profile) return;
    bonusStrategy = { profile: result.profile, configuration: result.configuration };
    latestBonusStatus = result.status;
    void scanBonusMarket();
  } catch (error) {
    if (bonusLoading === load) bonusError = error.message;
  } finally {
    if (bonusLoading === load) renderBonusStrategy(true);
  }
}

async function saveBonusConfiguration(configuration) {
  if (!bonusStrategy || bonusSaving) return;
  const { profile } = bonusStrategy;
  bonusSaving = true;
  bonusError = '';
  renderBonusStrategy(true);
  try {
    const saved = await window.fleetRentalBot.saveBonusStrategy(profile, configuration);
    if (S.settings?.playerProfile === profile) {
      bonusStrategy = { profile, configuration: saved };
      void checkBonusDemand();
    }
  } catch (error) {
    bonusError = error.message;
  } finally {
    bonusSaving = false;
    renderBonusStrategy(true);
  }
}

function saveBonusRule(rule) {
  const configuration = bonusStrategy.configuration;
  const rules = configuration.rules.filter(candidate => candidate.contractAddress !== rule.contractAddress);
  if (rule.fcfs || rule.maximumBidAtlas > 0) rules.push(rule);
  return saveBonusConfiguration({ ...configuration, rules });
}

setupBonusColumns();
$('bonus-search').oninput = () => renderBonusStrategy();
let bonusOpenedOnFirstClick = false;
$('open-bonus').onclick = event => {
  const opening = activeNav !== 'open-bonus';
  // If already open, the first click has already toggled the picker.
  if (event.detail === 2 && !bonusOpenedOnFirstClick) return;
  bonusOpenedOnFirstClick = opening;
  selectMainPanel('open-bonus');
  if (opening) void showBonusStrategy();
};
$('bonus-scan').onclick = () => void scanBonusMarket(true);
$('bonus-min-rate').onchange = event => {
  if (event.target.reportValidity() && bonusStrategy) {
    void saveBonusConfiguration({ ...bonusStrategy.configuration, minimumRateAtlasPerDay: Number(event.target.value) });
  }
};
$('bonus-panel').addEventListener('focusout', () => setTimeout(() => renderBonusStrategy(), 0));
window.fleetRentalBot.onBonusStatus(status => {
  latestBonusStatus = status;
  renderBonusStrategy();
  void checkBonusDemand();
});
