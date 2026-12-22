import { defaults, validateStrategy, type Strategy } from './snipper-rules.js';

const format = 'fleet-rental-bot-2/sniper-rules';
export const maxRuleBytes = 1024 * 1024;
type Rows = Pick<Strategy, 'valuations' | 'rules'>;

// Validate even disabled rows as complete rules, independently of other rows that
// may be mutually exclusive when enabled. Only copy fields returned by the validator.
function portable(rows: Rows) {
  if (!Array.isArray(rows?.valuations) || !Array.isArray(rows?.rules)) throw new Error('Invalid rule lists.');
  if (!rows.valuations.length && !rows.rules.length) throw new Error('No rules to transfer.');
  const valuations = rows.valuations.map(row => {
    const [valid] = validateStrategy({...defaults, valuations:[{...row,on:true}]}).valuations;
    return {...valid,on:false};
  });
  const rules = rows.rules.map(row => {
    if (!Array.isArray(row?.conditions) || row.conditions.some(c => typeof c?.key !== 'string'
      || !['string','number'].includes(typeof c.value))) throw new Error('Invalid custom rule condition.');
    const [valid] = validateStrategy({...defaults, rules:[{...row,on:true}]}).rules;
    return {...valid,on:false};
  });
  return { valuations, rules };
}

export function exportSniperRules(rows: Rows) {
  const validated = portable(rows);
  // Older clients would silently discard the restriction on import.
  const version = validated.valuations.some(v => v.noOtherShips) ? 2 : 1;
  const json = JSON.stringify({format, version, ...validated}, null, 2) + '\n';
  if (Buffer.byteLength(json) > maxRuleBytes) throw new Error('Rules exceed the 1 MB file limit.');
  return json;
}

export function importSniperRules(json: string) {
  if (Buffer.byteLength(json) > maxRuleBytes) throw new Error('Rules exceed the 1 MB file limit.');
  let file;
  try { file = JSON.parse(json.replace(/^\uFEFF/, '')); }
  catch { throw new Error('Invalid JSON. Select an exported Sniper rules file.'); }
  if (file?.format !== format || ![1,2].includes(file.version)) throw new Error('Unsupported Sniper rules file or version.');
  return portable(file);
}
