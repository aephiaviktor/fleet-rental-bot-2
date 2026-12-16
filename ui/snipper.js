let snipperData;
let snipperRequest = 0;
const snipperApi = window.fleetRentalBot;
function applySnipperSetting(settings) {
  const enabled = !!settings.useSStrategy;
  $('settings-snipper').checked = enabled;
  $('open-snipper').hidden = !enabled;
  if (!enabled || snipperData?.profile !== settings.playerProfile) {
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

function shipSelect(value, excluded, update) {
  const select = el('select');
  select.setAttribute('aria-label', 'Ship');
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
  const root = $('snipper-valuation');
  root.replaceChildren();
  const valuation = snipperData.config.valuation;
  const entries = valuation.ships;
  function column(title, control) {
    const label = el('label');
    label.append(el('span',title), control);
    root.append(label);
  }
  const enabled = snipperField('checkbox',valuation.on,'Enable Fleet Valuation',on => {
    valuation.on = on;
    renderSnipperRules();
  });
  const ready = () => entries.length && entries.every(item => item.name && item.maxRate > 0)
    && valuation.minimum > 0 && Number.isInteger(valuation.days) && valuation.days > 0;
  function check() {
    enabled.disabled = !valuation.on && !ready();
    $('snipper-valuation-note').textContent = ready() ? '' :
      'Enter days, at least one ship with Max rent/d and a positive Min fleet value/d to enable this rule.';
  }
  column('On',enabled);
  column('Days',snipperField('number',valuation.days,'Valuation days',v => { valuation.days=v; check(); }));
  entries.forEach((item,index) => {
    const otherShips = new Set(entries.filter(other => other !== item).map(other => other.name));
    column('Ship',shipSelect(item.name,otherShips,name => {
      item.name = name;
      renderValuation();
      renderSnipperRules();
    }));
    column('Max rent/d',snipperField('number',item.maxRate,'Max rent/d per ship',v => { item.maxRate=v; check(); }));
    root.append(snipperButton('×','Remove ' + (item.name || 'ship'),() => {
      entries.splice(index,1);
      if (!entries.length) valuation.on = false;
      renderValuation();
      renderSnipperRules();
    }));
  });
  const add = snipperButton('+ Add Ship','Add ship valuation',() => {
    entries.push({name:'', maxRate:null});
    renderValuation();
  });
  add.disabled = entries.length >= snipperData.ships.length;
  root.append(add);
  const minimum = snipperField('number',valuation.minimum,'Min fleet value/d',v => {
    valuation.minimum = Number.isFinite(v) ? v : null;
    check();
  });
  minimum.required = true;
  minimum.min = '0.00000001';
  column('Min fleet value/d',minimum);
  check();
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
    const valuation = snipperData.config.valuation;
    const excluded = new Set(valuation.on ? valuation.ships.map(s => s.name) : []);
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
    const conditions = el('div', null, 'snipper-conditions');
    const move = target => {
      if (target < 0 || target >= rules.length) return;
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
        rules.splice(index, 0, ...rules.splice(Number(from), 1));
        renderSnipperRules();
      }
    };
    controls.append(snipperButton('↑','Move rule up', () => move(index-1)),
      snipperButton('↓','Move rule down', () => move(index+1)),
      snipperButton('×','Delete rule', () => { rules.splice(index,1); renderSnipperRules(); }));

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
    row.append(snipperField('checkbox', rule.on, 'Enabled', v => rule.on = v), conditions,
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

async function editSnipper(save) {
  const generation = ++snipperRequest;
  $('snipper-save').disabled = $('snipper-form').disabled = true;
  $('snipper-result').textContent = save ? 'Saving…' : 'Loading…';
  try {
    let result;
    if (save) {
      const config = snipperData.config;
      config.maxCost = $('snipper-cost').valueAsNumber;
      config.maxRentals = $('snipper-limit').valueAsNumber;
      config.crew = $('snipper-crew').checked;
      config.sender = $('snipper-max').checked;
      result = await snipperApi.saveSnipper(snipperData.profile,config);
    } else result = await snipperApi.loadSnipper();
    if (generation !== snipperRequest) return;
    snipperData = result;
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
    $('snipper-result').textContent = error.message;
  } finally {
    if (generation === snipperRequest) $('snipper-save').disabled = $('snipper-form').disabled = !snipperData;
  }
}
document.addEventListener('DOMContentLoaded', () => {
  $('open-snipper').onclick = () => {
    selectMainPanel('open-snipper');
    if (!snipperData) void editSnipper(false);
  };
  const unsaved = () => { $('snipper-result').textContent = 'Unsaved changes · saved rules remain active'; };
  $('snipper-form').addEventListener('input',unsaved);
  $('snipper-rules').addEventListener('drop',unsaved);
  $('snipper-form').addEventListener('click', e => { if (e.target.closest('button')) unsaved(); });
  $('snipper-add').onclick = () => {
    snipperData.config.rules.push({ on:false, days:24, conditions:[], maxRate:null });
    renderSnipperRules();
  };
  $('snipper-save').onclick = () => void editSnipper(true);
  setInterval(async () => {
    if ($('snipper-panel').hidden || !snipperData) return;
    const result = await snipperApi.snipperStatus().catch(() => null);
    if (result && result.profile === snipperData?.profile) {
      $('snipper-status').textContent = result.message;
      snipperHistory(result.attempts);
    }
  }, 3000);
});
