import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parseWatchlist } from '../src/watchlist-store.js';

const tip = 'F4WRXScH5rjg4RCrQnr8gcZDBESYkq6ukgxLXSj9BTpK';
const cargo = '4qY4HLG2jxE4pCYm1FFm36BmH3CETc8zNsJ56KBM1jRQ';
const other = '11111111111111111111111111111111';
function entry(id:string, contractAddress='') {
  return {id,contractAddress,enabled:true,lcfs:id==='tip',requestedDurationSeconds:86400*24,
    maximumReservationBidAtlas:12000,maximumRentalRateAtlasPerDay:1200};
}
function editor() {
  const renderer = readFileSync('ui/app.js','utf8');
  const saves: any[] = [];
  const refreshes: string[] = [];
  const state = {};
  const entries = [entry('tip',tip),entry('draft'),entry('cargo')];
  const live = new Map([['tip',{ok:true,row:{snapshot:{fleetName:'TipTap Butch',activeRentalEndsAtMs:100}}}]]);
  const element = () => ({
    children:[] as any[], events:{} as Record<string,Function>,attrs:{} as Record<string,string>,
    append(...items:any[]){this.children.push(...items);},
    setAttribute(k:string,v:string){this.attrs[k]=v;},
    addEventListener(k:string,fn:Function){this.events[k]=fn;},
  });
  const api = runInNewContext([
    readFileSync('ui/rules-display.js','utf8'),
    renderer.slice(renderer.indexOf('const rejectedContracts'),renderer.indexOf('function fleetNameCell')),
    renderer.slice(renderer.indexOf('let watchlistWrite'),renderer.indexOf('function addRow')),
    '({contractCell,save})',
  ].join('\n'),{
    S:{document:{version:4,entries,visibleColumns:[]},live,timers:new Map()},
    el:element,input:(_type:string,value:string)=>({...element(),value}),$:()=>state,
    structuredClone,clearTimeout,renderLcfsOutcomes:()=>{},
    window:{fleetRentalBot:{saveWatchlist:async (doc:unknown)=>saves.push(parseWatchlist(JSON.stringify(doc)))}},
    refresh:async (ids:string[])=>{refreshes.push(...ids);},
  });
  return {api,entries,saves,refreshes};
}

test('duplicate TipTap draft never blocks a cargo row, even across rerenders',async()=>{
  const {api,entries,saves,refreshes}=editor();
  const [field,warning]=api.contractCell(entries[1]).children;
  field.value=' '+tip+' ';
  field.events.input();
  assert.equal(field.attrs['aria-invalid'],'true');
  assert.match(warning.textContent,/TipTap Butch .*row 1/);
  await field.events.change();
  assert.equal(saves.length,0);
  const [next]=api.contractCell(entries[2]).children;
  next.value=cargo;
  await next.events.change();
  assert.deepEqual(saves[0].entries.map((e:any)=>e.contractAddress),[tip,cargo]);
  assert.equal(saves[0].entries[0].lcfs,true);
  assert.deepEqual(refreshes,['cargo']);
  const [retry,note]=api.contractCell(entries[1]).children;
  assert.equal(retry.value,tip);
  assert.match(note.textContent,/Duplicate/);
  retry.value=other;
  await retry.events.change();
  assert.equal(note.hidden,true);
  assert.equal(saves[1].entries.length,3);
  assert.deepEqual(refreshes,['cargo','draft']);
});

test('editing an earlier row cannot displace another contract or send its LCFS settings',async()=>{
  const {api,entries,saves,refreshes}=editor();
  entries[2].contractAddress=cargo;
  const [field,warning]=api.contractCell(entries[0]).children;
  field.value=cargo;
  await field.events.change();
  assert.equal(field.value,tip);
  assert.match(warning.textContent,/Original contract kept/);
  entries[2].maximumReservationBidAtlas=2500;
  await api.save();
  assert.deepEqual(saves[0].entries.map((e:any)=>[e.contractAddress,e.lcfs]),[[tip,true],[cargo,false]]);
  assert.equal(saves[0].entries[1].maximumReservationBidAtlas,2500);
  assert.deepEqual(refreshes,[]);
});

test('blank and partial drafts cannot invalidate other edits or become active after removal',async()=>{
  const {api,entries,saves,refreshes}=editor();
  const [field]=api.contractCell(entries[1]).children;
  for(const candidate of ['',tip.slice(0,20),'0'.repeat(44),tip]){
    field.value=candidate;
    await field.events.change();
    await api.save();
    assert.equal(saves.at(-1).entries.length,1);
  }
  entries.shift();
  assert.equal(api.contractCell(entries[0]).children[0].value,'');
  await api.save();
  assert.equal(saves.at(-1).entries.length,0);
  assert.deepEqual(refreshes,[]);
});
