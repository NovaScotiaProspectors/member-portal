/* Project editing rules — ownership, administrator permissions, and the
 * Data Room URL validator. These are the server-side rules; the interface
 * hiding a control is not what stops a member using it, this is.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MEMBER_EDITABLE_FIELDS,
  ADMIN_ONLY_FIELDS,
  parseDataRoomUrl,
  planProjectEdit,
} = require('../server/projectEdits');

/* ── Data Room URL validation ───────────────────────────────────────────── */

test('accepts a Google Drive folder link', () => {
  const url = 'https://drive.google.com/drive/folders/1A2b3C4d5E6f7G8h9I0j';
  assert.deepEqual(parseDataRoomUrl(url), { ok: true, value: url });
});

test('accepts docs.google.com and a www. prefix', () => {
  assert.equal(parseDataRoomUrl('https://docs.google.com/document/d/abc/edit').ok, true);
  assert.equal(parseDataRoomUrl('https://www.drive.google.com/drive/folders/abc').ok, true);
});

test('an empty value is valid and means "no data room"', () => {
  // This is how a member removes a link they previously set.
  assert.deepEqual(parseDataRoomUrl(''), { ok: true, value: '' });
  assert.deepEqual(parseDataRoomUrl('   '), { ok: true, value: '' });
  assert.deepEqual(parseDataRoomUrl(null), { ok: true, value: '' });
  assert.deepEqual(parseDataRoomUrl(undefined), { ok: true, value: '' });
});

test('rejects http and other schemes', () => {
  for (const url of [
    'http://drive.google.com/drive/folders/abc',
    'ftp://drive.google.com/abc',
    'javascript:alert(1)//drive.google.com',
  ]) {
    const result = parseDataRoomUrl(url);
    assert.equal(result.ok, false, `${url} must be rejected`);
    assert.match(result.error, /https|full URL/);
  }
});

test('rejects non-Drive hosts, including lookalikes', () => {
  for (const url of [
    'https://example.com/folder',
    'https://drive.google.com.evil.test/folder',
    'https://notdrive.google.com/folder',
    'https://evil.test/?x=drive.google.com',
  ]) {
    const result = parseDataRoomUrl(url);
    assert.equal(result.ok, false, `${url} must be rejected`);
    assert.match(result.error, /Google Drive link/);
  }
});

test('rejects text that is not a URL at all', () => {
  const result = parseDataRoomUrl('drive.google.com/drive/folders/abc');
  assert.equal(result.ok, false, 'a bare host with no scheme is not a full URL');
  assert.match(result.error, /full URL/);
});

test('rejects an absurdly long link rather than storing it', () => {
  const long = `https://drive.google.com/drive/folders/${'a'.repeat(600)}`;
  assert.equal(parseDataRoomUrl(long).ok, false);
});

/* ── Ownership ──────────────────────────────────────────────────────────── */

test('the owner may edit their own project', () => {
  const result = planProjectEdit({
    body: { project: 'Burnt Point', operator: 'NSPA' },
    isOwner: true,
    isAdmin: false,
  });
  assert.equal(result.ok, true);
  assert.equal(result.changes.project, 'Burnt Point');
  assert.equal(result.changes.operator, 'NSPA');
});

test('a member may not edit a project owned by someone else', () => {
  const result = planProjectEdit({
    body: { project: 'Hijacked' },
    isOwner: false,
    isAdmin: false,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.match(result.error, /only edit your own projects/);
});

test('a non-owner is refused even when the body is empty', () => {
  // Authorization is decided before anything is inspected, so there is no
  // "harmless" edit that slips past the check.
  const result = planProjectEdit({ body: {}, isOwner: false, isAdmin: false });
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
});

test('every member-editable field is accepted from the owner', () => {
  const body = {};
  for (const field of MEMBER_EDITABLE_FIELDS) {
    if (field === 'dataRoomUrl') body[field] = 'https://drive.google.com/drive/folders/x';
    else if (field === 'commodities' || field === 'depositTypes') body[field] = ['Gold'];
    else body[field] = `value for ${field}`;
  }
  const result = planProjectEdit({ body, isOwner: true, isAdmin: false });
  assert.equal(result.ok, true);
  assert.deepEqual(result.changedFields.sort(), [...MEMBER_EDITABLE_FIELDS].sort());
});

/* ── Administrative fields ──────────────────────────────────────────────── */

test('a member cannot change administrative fields on their own project', () => {
  for (const field of ADMIN_ONLY_FIELDS) {
    const result = planProjectEdit({
      body: { project: 'Legitimate edit', [field]: 'x' },
      isOwner: true,
      isAdmin: false,
    });
    assert.equal(result.ok, false, `${field} must be refused`);
    assert.equal(result.status, 403);
    assert.match(result.error, new RegExp(field));
  }
});

test('an attempt to change ownership is refused, not silently dropped', () => {
  // Dropping it quietly would tell the member their edit succeeded.
  const result = planProjectEdit({
    body: { memberId: '00002' },
    isOwner: true,
    isAdmin: false,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /Only an administrator/);
});

test('a refused edit yields no changes at all', () => {
  const result = planProjectEdit({
    body: { project: 'New name', status: 'Approved' },
    isOwner: true,
    isAdmin: false,
  });
  assert.equal(result.ok, false);
  assert.equal(result.changes, undefined, 'the legitimate half must not be applied either');
});

test('an administrator may edit every field, including ownership and status', () => {
  const result = planProjectEdit({
    body: {
      project: 'Renamed by staff',
      memberId: '00007',
      status: 'Approved',
      reviewNote: 'Looks good',
      archived: true,
    },
    isOwner: false,
    isAdmin: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.changes.project, 'Renamed by staff');
  assert.equal(result.changes.memberId, '00007');
  assert.equal(result.changes.status, 'Approved');
  assert.equal(result.changes.reviewNote, 'Looks good');
  assert.equal(result.changes.archived, true);
});

test('an administrator editing their own project keeps admin powers', () => {
  const result = planProjectEdit({
    body: { status: 'Approved' },
    isOwner: true,
    isAdmin: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.changes.status, 'Approved');
});

/* ── Data Room through the edit path ────────────────────────────────────── */

test('the owner may add, change and remove the Data Room link', () => {
  const added = planProjectEdit({
    body: { dataRoomUrl: 'https://drive.google.com/drive/folders/first' },
    isOwner: true,
  });
  assert.equal(added.changes.dataRoomUrl, 'https://drive.google.com/drive/folders/first');

  const removed = planProjectEdit({ body: { dataRoomUrl: '' }, isOwner: true });
  assert.equal(removed.ok, true);
  assert.equal(removed.changes.dataRoomUrl, '', 'an empty value clears the link');
});

test('a bad Data Room link fails the whole edit with a 400', () => {
  const result = planProjectEdit({
    body: { project: 'Fine', dataRoomUrl: 'https://example.com/folder' },
    isOwner: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.match(result.error, /Google Drive link/);
});

/* ── Shape of the edit ──────────────────────────────────────────────────── */

test('fields absent from the body are left untouched', () => {
  const result = planProjectEdit({ body: { project: 'Only this' }, isOwner: true });
  assert.deepEqual(result.changedFields, ['project']);
  assert.deepEqual(Object.keys(result.changes), ['project']);
});

test('list fields are trimmed and emptied entries dropped', () => {
  const result = planProjectEdit({
    body: { commodities: [' Gold ', '', 'Copper'], depositTypes: 'Vein, , Porphyry' },
    isOwner: true,
  });
  assert.deepEqual(result.changes.commodities, ['Gold', 'Copper']);
  assert.deepEqual(result.changes.depositTypes, ['Vein', 'Porphyry']);
});

test('archived is coerced to a real boolean', () => {
  assert.equal(planProjectEdit({ body: { archived: 'true' }, isAdmin: true }).changes.archived, true);
  assert.equal(planProjectEdit({ body: { archived: false }, isAdmin: true }).changes.archived, false);
});

test('id, tenures and documents are not editable by anyone', () => {
  const result = planProjectEdit({
    body: { id: 'PRJ-99999', tenures: [{ tenureNumber: '1234' }], documents: [], createdAt: '2020-01-01' },
    isOwner: true,
    isAdmin: true,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.changedFields, [], 'none of these are editable through this path');
});

/* Primary commodity is canonical array entry zero, across API and map. */
const { normalizeSubmissionCommodities } = require('../server/projectEdits');

test('explicit primary wins over alphabetical checkbox and stale array order', () => {
  assert.deepEqual(normalizeSubmissionCommodities({
    primaryCommodity: 'Au', secondaryCommodities: ['Ag', 'Cu', 'au', 'AG'],
    commodities: ['Ag', 'Au', 'Cu'],
  }), { ok: true, commodities: ['Au', 'Ag', 'Cu'] });
});

test('primary only is valid; missing or ambiguous primaries are rejected', () => {
  assert.deepEqual(normalizeSubmissionCommodities({ primaryCommodity: 'Li' }),
    { ok: true, commodities: ['Li'] });
  for (const primaryCommodity of ['', ' ', ['Au', 'Ag'], 'Au, Ag', null]) {
    assert.equal(normalizeSubmissionCommodities({ primaryCommodity, commodities: ['Au'] }).ok, false);
  }
  assert.equal(normalizeSubmissionCommodities({ primaryCommodity: 'Au', secondaryCommodities: 'Ag' }).ok, false);
});

test('legacy lists and member edits preserve the explicit first code', () => {
  assert.deepEqual(normalizeSubmissionCommodities({ commodities: 'Cu, Ag, Au' }),
    { ok: true, commodities: ['Cu', 'Ag', 'Au'] });
  const result = planProjectEdit({ isOwner: true, body: { commodities: 'Au, Ag, Cu' } });
  assert.deepEqual(result.changes.commodities, ['Au', 'Ag', 'Cu']);
});

test('new submission array survives JSON and comma-separated storage and colours by primary', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const source = fs.readFileSync(require('node:path').join(__dirname, '../public/src/modules/map.js'), 'utf8');
  const color = vm.runInNewContext(source.slice(source.indexOf('    function projectCommodityColor'),
    source.indexOf('    // Below this zoom')) + '\nprojectCommodityColor');
  for (const [primary, secondaries, expected] of [
    ['Au', ['Ag', 'Cu'], '#FFD700'], ['Ag', ['Au'], '#D7DCE2'], ['Cu', ['Ag', 'Au'], '#E67E22'],
  ]) {
    const result = normalizeSubmissionCommodities({ primaryCommodity: primary, secondaryCommodities: secondaries });
    assert.equal(color(JSON.parse(JSON.stringify(result.commodities))), expected);
    assert.equal(color(result.commodities.join(', ')), expected);
  }
});

test('submission controls exclude primary from the secondary list even after changing primary', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const source = fs.readFileSync(require('node:path').join(__dirname, '../public/src/modules/script.js'), 'utf8');
  // Minimal DOM harness executing the real form control code, not a reimplementation of selection.
  function node(tag = '') {
    const classes = new Set();
    return {
      tag, children: [], dataset: {}, style: {}, value: '', checked: false, disabled: false, events: {},
      classList: {
        toggle(c, force) { const on = force === undefined ? !classes.has(c) : force; on ? classes.add(c) : classes.delete(c); return on; },
        contains(c) { return classes.has(c); }, remove(c) { classes.delete(c); },
      },
      appendChild(child) { this.children.push(child); child.remove=()=>{this.children=this.children.filter(c=>c!==child)}; },
      replaceChildren() { this.children = []; },
      addEventListener(e, f) { this.events[e] = f; }, setAttribute(){},
      querySelector(selector) { if (selector==='input') return this.children[0].children[0]; return this.text; },
      querySelectorAll(selector) {
        return this.children.filter(c=>c.className === 'commodity-item'
          && (selector !== '.commodity-item.checked' || c.classList.contains('checked')));
      },
    };
  }
  const nodes = Object.fromEntries(['primaryCommodity','commodityBtn','commodityList','commoditySearch','commodityEmpty'].map(id=>[id,node()]));
  nodes.commodityBtn.text = node();
  const document = { getElementById: id=>nodes[id], createElement: node, createTextNode: text=>({text}),
    addEventListener(){} };
  const { buildCommodities, selectedSecondaryCommodities } = vm.runInNewContext(source.slice(
    source.indexOf('const primaryCommodity = document.getElementById'), source.indexOf('// Pull the commodity + deposit-type options'))
    + '\n({ buildCommodities, selectedSecondaryCommodities })', { document });
  buildCommodities(['Ag','Au','Cu','au']);
  assert.equal(nodes.primaryCommodity.children.length, 4);
  nodes.primaryCommodity.value='Au';
  nodes.primaryCommodity.events.change();
  const [silver,gold,copper]=nodes.commodityList.children;
  assert.equal(gold.querySelector('input').disabled,true);
  const check = item => { const input=item.querySelector('input');input.checked=true;input.events.change(); };
  check(silver);check(copper);
  assert.deepEqual(Array.from(selectedSecondaryCommodities()),['Ag','Cu']);
  nodes.primaryCommodity.value='Ag';nodes.primaryCommodity.events.change();
  assert.equal(silver.querySelector('input').checked,false);
  assert.equal(gold.querySelector('input').disabled,false);
  assert.deepEqual(Array.from(selectedSecondaryCommodities()),['Cu']);
  check(gold);
  assert.deepEqual(Array.from(selectedSecondaryCommodities()),['Au','Cu']);
});
