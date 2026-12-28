const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { resolveProjectCommodityFields, planProjectEdit } = require('../server/projectEdits');

test('explicit database primary overrides an alphabetised list and stale submission', () => {
  assert.deepEqual(resolveProjectCommodityFields(
    { primaryCommodity: 'Au', commodities: 'Ag, Cu, Au' },
    { primaryCommodity: 'Ag', commodities: ['Ag','Au'] }
  ), { primaryCommodity: 'Au', primaryCommodityConfirmed: true, commodities: ['Au','Ag','Cu'] });
});

test('null remains unconfirmed; old deployment uses explicit payload; no commodity stays blank', () => {
  assert.deepEqual(resolveProjectCommodityFields({ primaryCommodity: null, commodities: 'Ag, Au' }, {primaryCommodity:'Au'}),
    {primaryCommodity:'Ag', primaryCommodityConfirmed:false, commodities:['Ag','Au']});
  assert.deepEqual(resolveProjectCommodityFields({ commodities: 'Ag, Au' }, {primaryCommodity:'Au'}),
    {primaryCommodity:'Au', primaryCommodityConfirmed:true, commodities:['Au','Ag']});
  assert.deepEqual(resolveProjectCommodityFields({}, {}),
    {primaryCommodity:'', primaryCommodityConfirmed:false, commodities:[]});
});

test('primary code is included even if missing from list; duplicates are case-insensitive', () => {
  assert.deepEqual(resolveProjectCommodityFields({primaryCommodity:'Li', commodities:'Be, be, Cu'}).commodities, ['Li','Be','Cu']);
});

test('owner or administrator can edit primary and secondary together; unrelated edit does not touch commodities', () => {
  const plan = planProjectEdit({isOwner:true, body:{primaryCommodity:'Au',secondaryCommodities:'Ag, Cu, au'}, currentCommodities:['Ag','Au']});
  assert.deepEqual(plan.changes, {primaryCommodity:'Au', commodities:['Au','Ag','Cu']});
  assert.deepEqual(planProjectEdit({isAdmin:true, body:{description:'Updated'}}).changes,{description:'Updated'});
  assert.equal(planProjectEdit({isOwner:true, body:{primaryCommodity:'Au, Ag'}}).ok,false);
  assert.equal(planProjectEdit({body:{primaryCommodity:'Au'}}).status,403);
});

const source = fs.readFileSync(require.resolve('../public/src/modules/map.js'), 'utf8');
const { projectCommodityColor, projectBoundaryStyles } = vm.runInNewContext(
  source.slice(source.indexOf('    function projectCommodityColor'),source.indexOf('    // Below this zoom')) +
  '\n({ projectCommodityColor, projectBoundaryStyles })');
test('map colours and adjacent styles respect explicit primary, regardless of array order', () => {
  assert.equal(projectCommodityColor(['Ag','Au'], 'Au'),'#FFD700');
  assert.equal(projectCommodityColor(['Au','Cu'], 'Cu'),'#E67E22');
  assert.equal(projectCommodityColor(['Ag','Au']),'#D7DCE2');
  const styles = projectBoundaryStyles([
    {id:'a', primaryCommodity:'Au', commodities:['Ag','Au'], bbox:[-63,45,-62.98,45.02]},
    {id:'b', primaryCommodity:'Au', commodities:['Au'], bbox:[-62.98,45,-62.96,45.02]},
  ]);
  assert.equal(styles.get('a').color,styles.get('b').color);
  assert.notEqual(styles.get('a').dashArray,styles.get('b').dashArray);
});

const server = fs.readFileSync(require.resolve('../server/server.js'),'utf8');
const model = vm.runInNewContext(
  server.slice(server.indexOf('function supabaseProjectToRow'),server.indexOf('async function nextSupabaseProjectId')) +
  '\n({supabaseProjectToRow, submissionToProjectRow, writeSupabaseProject})',
  { listText: v => (v || []).join(', '), documentsCellText: () => '', console: { warn() {} } });
test('Supabase insert, independent table update, read and pre-migration fallback using isolated mocked rows', async () => {
  let stored;
  const row = model.submissionToProjectRow({id:'TEST',primaryCommodity:'Au',commodities:['Au','Ag']});
  await model.writeSupabaseProject(async patch => { stored = {...patch}; return [stored]; },row);
  assert.equal(stored.primary_commodity,'Au');
  assert.equal(stored.commodities_text,'Au, Ag');
  stored.primary_commodity='Ag';
  assert.equal(resolveProjectCommodityFields(model.supabaseProjectToRow(stored),{primaryCommodity:'Au'}).primaryCommodity,'Ag');
  let calls=0;
  await model.writeSupabaseProject(async patch => {
    calls++;
    if ('primary_commodity' in patch) throw Error("Could not find the 'primary_commodity' column in the schema cache");
    assert.equal(patch.commodities_text,'Au, Ag');
    return [patch];
  },row);
  assert.equal(calls,2);
});
