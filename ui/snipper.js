let snipperData;
let snipperCheckedUntil = 0;
let snipperDisableOnly = false;
let snipperDirty = false;
let snipperOriginal = new Set();

function updateSnipperAction() {
  $('snipper-save').textContent = snipperCheckedUntil > Date.now() || snipperDisableOnly ? 'Save rules' : 'Check rules';
}

function snipperChanged(rule, disableOnly = false) {
  snipperDisableOnly = disableOnly && !snipperDirty;
  if (!disableOnly) snipperDirty = true;
  snipperCheckedUntil = 0;
  $('snipper-preview').replaceChildren();
  if (rule) rule.on = false;
  for (const item of [...snipperData.config.valuations,...snipperData.config.rules]) {
    if (!snipperOriginal.has(item)) item.on = false;
  }
  for (const box of $('snipper-form').querySelectorAll('input[data-activation]')) {
    box.checked = box.rule.on;
    box.disabled = !box.checked;
  }
  updateSnipperAction();
}

function activation(rule,label) {
  const box = snipperField('checkbox',rule.on,label,on=>{
    rule.on = on;
    if (!snipperCheckedUntil) {
      box.disabled = !on;
      snipperDisableOnly = !snipperDirty;
    }
    updateSnipperAction();
    if (rule.ships) renderSnipperRules();
  });
  box.rule = rule;
  box.setAttribute('data-activation','');
  box.disabled = !rule.on && snipperCheckedUntil <= Date.now();
  return box;
}

let snipperRequest = 0;
const snipperApi = window.fleetRentalBot;
function applySnipperSetting(settings) {
  if (snipperData?.profile !== settings.playerProfile) {
    snipperRequest++;
    snipperData = null;
    if (activeNav === 'open-snipper') selectMainPanel('open-reservations');
  }
}

function snipperButton(text, title, action) {
  const button = el('button', text);
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label', title);
  button.onclick = action;
  return button;
}

function snipperField(type, value, label, update) {
  const control = el('input');
  control.type = type;
  control.setAttribute('aria-label', label);
  if (type === 'checkbox') control.checked = value;
  else control.value = value ?? '';
  if (type === 'number') control.step = 'any';
  control.oninput = () => update(type === 'checkbox' ? control.checked :
    type === 'number' ? control.valueAsNumber : control.value);
  return control;
}

const noOtherShipOption = '__no_other_ship__';

function shipSelect(value, excluded, update, offerNoOtherShip = false) {
  const select = el('select');
  select.setAttribute('aria-label', 'Ship');
  if (offerNoOtherShip) select.add(new Option('No other ship', noOtherShipOption));
  select.add(new Option('Select ship', ''));
  let group;
  for (const ship of snipperData.ships) {
    if (excluded.has(ship.name)) continue;
    if (group?.label !== ship.size) {
      group = el('optgroup');
      group.label = ship.size;
      select.append(group);
    }
    group.append(new Option(ship.name, ship.name));
  }
  // Keep conflicts visible until the user resolves them. Never silently change saved rules.
  if (value && excluded.has(value)) select.add(new Option(value + ' · already valued',value));
  select.value = value ?? '';
  select.onchange = () => update(select.value);
  return select;
}

function renderValuation() {
  const list = $('snipper-valuation');
  list.replaceChildren();
  const rules = snipperData.config.valuations;
  rules.forEach((valuation,index) => {
    const row = el('div',null,'snipper-valuation-row');
    row.rule = valuation;
    list.append(row);
    valuationFields(row,valuation);
    const move = offset => {
      const target = index + offset;
      if (target < 0 || target >= rules.length) return;
      snipperChanged();
      rules.splice(target,0,...rules.splice(index,1));
      renderValuation();
    };
    const controls = el('div',null,'snipper-controls');
    controls.append(snipperButton('↑','Move valuation up',()=>move(-1)),
      snipperButton('↓','Move valuation down',()=>move(1)),
      snipperButton('×','Delete valuation',()=>{
        rules.splice(index,1);
        snipperChanged(null,true);
        renderValuation();
        renderSnipperRules();
      }));
    row.prepend(controls);
  });
}

function valuationFields(root,valuation) {
  const entries = valuation.ships;
  function column(title, control) {
    const label = el('label');
    label.append(el('span',title), control);
    root.append(label);
  }
  column('On',activation(valuation,'Enable Fleet Valuation'));
  column('Days',snipperField('number',valuation.days,'Valuation days',v => { valuation.days=v; }));
  entries.forEach((item,index) => {
    const otherShips = new Set(entries.filter(other => other !== item).map(other => other.name));
    column('Ship',shipSelect(item.name,otherShips,name => {
      if (name === noOtherShipOption) {
        snipperChanged(valuation);
        valuation.noOtherShips = true;
        // Keep configured ships and prices when selecting the rule-wide option.
        if (!item.name && entries.length > 1) entries.splice(index,1);
      } else {
        item.name = name;
      }
      renderValuation();
      renderSnipperRules();
    }, !valuation.noOtherShips));
    column('Max rent/d',snipperField('number',item.maxRate,'Max rent/d per ship',v => { item.maxRate=v; }));
    root.append(snipperButton('×','Remove ' + (item.name || 'ship'),() => {
      snipperChanged(valuation);
      entries.splice(index,1);
      if (!entries.length) valuation.on = false;
      renderValuation();
      renderSnipperRules();
    }));
  });
  if (valuation.noOtherShips) {
    root.append(snipperButton('No other ship ×','Remove No other ship restriction',() => {
      snipperChanged(valuation);
      delete valuation.noOtherShips;
      renderValuation();
      renderSnipperRules();
    }));
  }
  const add = snipperButton('+ Add Ship','Add ship valuation',() => {
    snipperChanged(valuation);
    entries.push({name:'', maxRate:null});
    renderValuation();
  });
  add.disabled = entries.length >= snipperData.ships.length;
  root.append(add);
  const minimum = snipperField('number',valuation.minimum,'Min fleet value/d',v => {
    valuation.minimum = Number.isFinite(v) ? v : null;

  });
  minimum.required = true;
  minimum.min = '0.00000001';
  column('Min fleet value/d',minimum);

}

function conditionValue(condition) {
  const { key, value } = condition;
  const label = snipperData.labels[key];
  if (!['crew','ship','exclude'].includes(key)) {
    const owner = key === 'owner' || key === 'excludeOwner';
    const input = snipperField(owner ? 'text' : 'number', value, label, next => condition.value = next);
    input.placeholder = owner ? 'Owner wallet' : 'Value';
    return input;
  }
  if (key !== 'crew') {
    const excluded = new Set(snipperData.config.valuations.filter(v=>v.on).flatMap(v=>v.ships.map(s=>s.name)));
    return shipSelect(value, excluded, next => condition.value = next);
  }
  const select = el('select');
  select.setAttribute('aria-label', label);
  select.add(new Option('Yes', 'Yes'));
  select.add(new Option('No', 'No'));
  select.value = value ?? '';
  select.onchange = () => condition.value = select.value;
  return select;
}

function renderSnipperRules() {
  const rules = snipperData.config.rules;
  const root = $('snipper-rules');
  root.replaceChildren();
  const header = el('div', null, 'snipper-row snipper-heading');
  for (const name of ['On', 'Conditions · all must match', 'Days', 'Max rent/d']) header.append(el('span', name));
  root.append(header);
  rules.forEach((rule, index) => {
    const row = el('div', null, 'snipper-row');
    row.rule = rule;
    const conditions = el('div', null, 'snipper-conditions');
    const move = target => {
      if (target < 0 || target >= rules.length) return;
      snipperChanged();
      rules.splice(target, 0, ...rules.splice(index, 1));
      renderSnipperRules();
    };
    const controls = el('div', null, 'snipper-controls');
    controls.draggable = true;
    controls.ondragstart = e => e.dataTransfer.setData('application/x-snipper', String(index));
    row.ondragover = event => event.preventDefault();
    row.ondrop = event => {
      event.preventDefault();
      const from = event.dataTransfer.getData('application/x-snipper');
      if (from && rules[Number(from)]) {
        snipperChanged();
        rules.splice(index, 0, ...rules.splice(Number(from), 1));
        renderSnipperRules();
      }
    };
    controls.append(snipperButton('↑','Move rule up', () => move(index-1)),
      snipperButton('↓','Move rule down', () => move(index+1)),
      snipperButton('×','Delete rule', () => { rules.splice(index,1); snipperChanged(null,true); renderSnipperRules(); }));

    const items = rule.conditions;
    [...items, null].forEach((item, i) => {
      const pair = el('div', null, 'snipper-pair');
      const field = el('select');
      field.setAttribute('aria-label', 'Condition ' + (i+1));
      field.add(new Option(item ? 'Remove' : '+ Condition', ''));
      for (const [key,label] of Object.entries(snipperData.labels)) {
        // Existing quantity constraints remain editable until explicitly removed.
        const legacy = key === 'minQty' || key === 'maxQty';
        if (legacy && item?.key !== key) continue;
        const option = new Option(legacy ? label + ' (legacy)' : label, key);
        field.add(option);
      }
      field.value = item?.key || '';
      field.onchange = () => {
        const key = field.value;
        if (item?.key === 'ship' && key !== 'ship') {
          for (let j=i+1; j<items.length && !['ship','exclude'].includes(items[j].key);) {
            if (['minQty','maxQty'].includes(items[j].key)) items.splice(j,1);
            else j++;
          }
        }
        if (!key) items.splice(i,1);
        else items[i] = { key, value: key === 'crew' ? 'Yes' : null };
        renderSnipperRules();
      };
      pair.append(field);
      if (item) pair.append(conditionValue(item));
      conditions.append(pair);
    });
    conditions.append(controls);
    row.append(activation(rule,'Enabled'), conditions,
      snipperField('number', rule.days, 'Days', v => rule.days = v),
      snipperField('number', rule.maxRate, 'Max rent/d', v => rule.maxRate = v));
    root.append(row);
  });
}

function snipperHistory(rows) {
  const root = $('snipper-history');
  root.replaceChildren();
  if (!rows.length) return;
  const table = el('table');
  const head = el('tr');
  for (const name of ['Time', 'Fleet', 'Days', 'Matched rate/d', 'To send', 'Result']) head.append(el('th', name));
  table.append(head);
  for (const item of rows) {
    const row = el('tr');
    const link = snipperButton(item.status,'View transaction', () => snipperApi.openHistoryTransaction(item.signature));
    const cell = el('td');
    cell.append(link);
    row.append(el('td',new Date(item.created).toLocaleString()),el('td',item.fleet),el('td',item.days),
      el('td',n(item.rate)),el('td',item.elapsed+' ms'),cell);
    table.append(row);
  }
  root.append(table);
}

function showSnipperPreview(result) {
  const root = $('snipper-preview');
  root.replaceChildren();
  const count = result.count;
  root.append(el('strong',count ? count + (count===1?' currently available fleet matches':' currently available fleets match') + ' your rules.'
    : 'No currently available fleets match your rules.',count?'warning':''));
  root.append(el('small',result.scanned+' available fleets checked · '+(result.cached?'Cached snapshot':'Snapshot')+
    ' at '+new Date(result.at).toLocaleTimeString()+' · All matching rules shown, including disabled ones. Only the first enabled match can rent.'));
  if (result.skipped) root.append(el('small',result.skipped+' legacy or missing fleet records skipped.'));
  if (!count) return;
  const table = el('table');
  const header = el('tr');
  for (const title of ['Fleet','Rule','Value/d','Rent/d','Days','Total rent']) header.append(el('th',title));
  table.append(header);
  for (const match of result.matches) {
    const row = el('tr');
    row.title = match.contract;
    for (const cell of [match.name,match.rule,n(match.value),n(match.rate),match.days,n(match.total)]) row.append(el('td',cell));
    table.append(row);
  }
  root.append(table);
}

function setSniperBusy(busy) {
  for (const id of ['snipper-save','snipper-form','sniper-import','sniper-export']) $(id).disabled = busy;
}

async function transferSniperRules(importing) {
  if (!snipperData || $('snipper-form').disabled) return;
  const generation = ++snipperRequest;
  const { valuations, rules } = snipperData.config;
  const result = $('snipper-result');
  setSniperBusy(true);
  try {
    if (!importing) {
      const saved = await snipperApi.exportSniperRules({ valuations, rules });
      if (saved && generation === snipperRequest) {
        result.className = '';
        result.textContent = 'JSON exported. Local settings and activation states stay with this profile.';
      }
      return;
    }
    const rows = await snipperApi.importSniperRules();
    if (!rows || generation !== snipperRequest) return;
    let added = 0;
    const append = (current, incoming, key) => {
      const seen = new Set(current.map(key));
      for (const row of incoming) {
        const id = key(row);
        if (seen.has(id)) continue;
        seen.add(id);
        current.push({...row,on:false});
        added++;
      }
    };
    append(valuations, rows.valuations, r => JSON.stringify([r.days,r.minimum,!!r.noOtherShips,r.ships.map(s=>[s.name,s.maxRate])]));
    append(rules, rows.rules, r => JSON.stringify([r.days,r.maxRate,r.conditions.map(c=>[c.key,c.value])]));
    const skipped = rows.valuations.length + rows.rules.length - added;
    result.className = '';
    if (!added) {
      result.textContent = 'All rules already exist. No changes made.';
      return;
    }
    snipperChanged();
    renderValuation();
    renderSnipperRules();
    result.textContent = 'Imported ' + added + ' disabled · ' + skipped + ' duplicates skipped. Check rules, select On and save. Saved rules remain active.';
  } catch (error) {
    if (generation !== snipperRequest) return;
    result.className = 'warning';
    result.textContent = error.message.replace(/^Error invoking remote method 'sniper:[^']+': (Error: )?/, '');
  } finally {
    if (generation === snipperRequest) setSniperBusy(!snipperData);
  }
}

async function editSnipper(save) {
  const generation = ++snipperRequest;
  setSniperBusy(true);
  const checking = save && !(snipperCheckedUntil > Date.now() || snipperDisableOnly);
  $('snipper-result').className = '';
  $('snipper-result').textContent = checking ? 'Checking market…' : save ? 'Saving…' : 'Loading…';
  try {
    let result;
    if (save) {
      const config = snipperData.config;
      config.maxCost = $('snipper-cost').valueAsNumber;
      config.maxRentals = $('snipper-limit').valueAsNumber;
      config.crew = $('snipper-crew').checked;
      config.sender = $('snipper-max').checked;
      if (checking) {
        const preview = await snipperApi.checkSniper(snipperData.profile,config);
        if (generation !== snipperRequest) return;
        snipperCheckedUntil = preview.expires;
        showSnipperPreview(preview);
        $('snipper-result').textContent = 'Check complete. Select On for the rules you want to activate, then save.';
        renderValuation();
        renderSnipperRules();
        updateSnipperAction();
        return;
      }
      result = await snipperApi.saveSnipper(snipperData.profile,config);
    } else result = await snipperApi.loadSnipper();
    if (generation !== snipperRequest) return;
    snipperData = result;
    snipperCheckedUntil = 0;
    snipperDisableOnly = snipperDirty = false;
    snipperOriginal = new Set([...result.config.valuations,...result.config.rules].filter(r=>r.on));
    if (!save) $('snipper-preview').replaceChildren();
    updateSnipperAction();
    $('snipper-cost').value = result.config.maxCost;
    $('snipper-limit').value = result.config.maxRentals;
    $('snipper-crew').checked = result.config.crew;
    $('snipper-max').checked = result.config.sender;
    $('snipper-status').textContent = result.message;
    $('snipper-result').textContent = save ? 'Saved' : '';
    renderValuation();
    renderSnipperRules();
    snipperHistory(result.attempts);
  } catch (error) {
    if (generation !== snipperRequest) return;
    if (snipperData) {
      snipperChanged();
      renderValuation();
      renderSnipperRules();
    }
    $('snipper-result').className = 'warning';
    $('snipper-result').textContent = error.message.replace(/^Error invoking remote method 'snipp?er:[^']+': (?:Error: )?/, '');
  } finally {
    if (generation === snipperRequest) setSniperBusy(!snipperData);
  }
}
document.addEventListener('DOMContentLoaded', () => {
  $('open-snipper').onclick = () => {
    selectMainPanel('open-snipper');
    if (!snipperData) void editSnipper(false);
  };
  const unsaved = () => { $('snipper-result').textContent = 'Unsaved changes · saved rules remain active'; };
  $('snipper-form').addEventListener('input',event=>{
    unsaved();
    if (event.target.hasAttribute('data-activation')) return;
    const rule = event.target.closest('.snipper-row,.snipper-valuation-row')?.rule;
    snipperChanged(rule);
    if (rule?.ships) renderSnipperRules();
  },true);
  $('snipper-rules').addEventListener('drop',unsaved);
  $('snipper-form').addEventListener('click', e => { if (e.target.closest('button')) unsaved(); });
  $('snipper-add-valuation').onclick = () => {
    snipperChanged();
    snipperData.config.valuations.push({on:false,days:24,ships:[],minimum:null});
    renderValuation();
  };
  $('snipper-add').onclick = () => {
    snipperChanged();
    snipperData.config.rules.push({ on:false, days:24, conditions:[], maxRate:null });
    renderSnipperRules();
  };
  $('sniper-import').onclick = () => transferSniperRules(true);
  $('sniper-export').onclick = () => transferSniperRules(false);
  $('snipper-save').onclick = () => void editSnipper(true);
  setInterval(async () => {
    if ($('snipper-panel').hidden || !snipperData) return;
    if (snipperCheckedUntil && Date.now() >= snipperCheckedUntil && !$('snipper-form').disabled) {
      snipperChanged();
      renderValuation();
      renderSnipperRules();
      $('snipper-result').textContent = 'Market check expired. Check again before enabling rules.';
    }
    const result = await snipperApi.snipperStatus().catch(() => null);
    if (result && result.profile === snipperData?.profile) {
      $('snipper-status').textContent = result.message;
      snipperHistory(result.attempts);
    }
  }, 3000);
});
