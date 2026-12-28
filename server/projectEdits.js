/* ── Project editing: what may change, and who may change it ────────────────
 * The rules live here rather than inline in the route so they can be tested
 * directly, and so there is exactly one place that decides them. The interface
 * hides controls a member may not use, but that is a courtesy — this module is
 * what actually enforces it, and it runs on every request.
 *
 * Three tiers:
 *   · MEMBER_EDITABLE_FIELDS — the project's own description of itself. The
 *     owner may change these, and so may an administrator.
 *   · ADMIN_ONLY_FIELDS — ownership, review outcome, archive state, and the
 *     member identity copied onto the record. Only an administrator.
 *   · everything else (id, tenures, timestamps, documents) is not editable
 *     through this path at all, by anyone.
 * ──────────────────────────────────────────────────────────────────────────── */

const MEMBER_EDITABLE_FIELDS = [
  'project', 'operator', 'description', 'commodities', 'primaryCommodity', 'depositTypes',
  'projectStage', 'resourceEstimate', 'resourceSource', 'website', 'dataRoomUrl',
];

const ADMIN_ONLY_FIELDS = [
  'memberId', 'status', 'archived', 'reviewNote', 'reviewedBy', 'reviewedAt',
  'firstName', 'lastName', 'email', 'phone',
];

// Fields that arrive as arrays of short labels rather than free text.
const LIST_FIELDS = new Set(['commodities', 'depositTypes']);

const TEXT_MAX = 4000;
const LIST_ITEM_MAX = 120;
const URL_MAX = 500;

/* ── Data Room ─────────────────────────────────────────────────────────────
 * A Google Drive folder link, supplied by the member, replacing the old
 * per-project file uploads. Only https and only Google's own Drive hosts:
 * anything else is either a mistake or an attempt to point members somewhere
 * they would reasonably assume is Drive.
 * ──────────────────────────────────────────────────────────────────────────── */

const DATA_ROOM_HOSTS = new Set([
  'drive.google.com',
  'docs.google.com',
]);

/**
 * @returns {{ ok: true, value: string } | { ok: false, error: string }}
 *   An empty value is valid and means "no data room" — that is how a member
 *   removes a link they previously set.
 */
function parseDataRoomUrl(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return { ok: true, value: '' };

  if (raw.length > URL_MAX) {
    return { ok: false, error: `The Data Room link must be ${URL_MAX} characters or fewer.` };
  }

  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: 'The Data Room link must be a full URL, starting with https://' };
  }

  if (url.protocol !== 'https:') {
    return { ok: false, error: 'The Data Room link must start with https:// — http and other schemes are not accepted.' };
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (!DATA_ROOM_HOSTS.has(host)) {
    return {
      ok: false,
      error: 'The Data Room link must be a Google Drive link (drive.google.com or docs.google.com).',
    };
  }

  return { ok: true, value: url.toString() };
}

/* ── Applying an edit ───────────────────────────────────────────────────── */

function clampText(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function clampList(value) {
  const list = Array.isArray(value) ? value : String(value == null ? '' : value).split(',');
  return list.map(item => clampText(item, LIST_ITEM_MAX)).filter(Boolean);
}

/**
 * New submissions specify a primary code separately. The stored representation
 * also retains an ordered commodity array for filters and legacy clients.
 * Legacy callers that send only the array retain their existing first entry.
 */
function normalizeSubmissionCommodities(body = {}) {
  const explicit = Object.prototype.hasOwnProperty.call(body, 'primaryCommodity');
  const primary = explicit ? body.primaryCommodity : clampList(body.commodities)[0];
  if (typeof primary !== 'string' || !primary.trim() || primary.length > LIST_ITEM_MAX || primary.includes(',')) {
    return { ok: false, error: 'Choose one primary commodity.' };
  }
  const secondary = explicit ? (body.secondaryCommodities ?? []) : clampList(body.commodities).slice(1);
  if (!Array.isArray(secondary) || secondary.some(value =>
    typeof value !== 'string' || !value.trim() || value.length > LIST_ITEM_MAX || value.includes(','))) {
    return { ok: false, error: 'Secondary commodities must be a list of commodity codes.' };
  }
  const unique = new Set();
  const commodities = [primary, ...secondary].map(value => value.trim()).filter(value => {
    const key = value.toLowerCase();
    if (unique.has(key)) return false;
    unique.add(key);
    return true;
  });
  return { ok: true, commodities };
}

/** Resolve the table's explicit field ahead of the legacy submission payload.
 * A null table value is intentionally unconfirmed; an absent column is a
 * pre-migration deployment and can use the explicit submission payload.
 * The complete commodity list is still available to filters and searches.
 */
function resolveProjectCommodityFields(row = {}, submission = {}) {
  const tableHasPrimary = row.primaryCommodity !== undefined;
  const explicit = row.primaryCommodityConfirmed === false ? ''
    : clampText(tableHasPrimary ? row.primaryCommodity : submission.primaryCommodity, LIST_ITEM_MAX);
  const listed = clampList(row.commodities !== undefined ? row.commodities : submission.commodities);
  const primaryCommodity = explicit || listed[0] || '';
  const seen = new Set();
  const commodities = [primaryCommodity, ...listed].filter(value => {
    const key = value.toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { primaryCommodity, primaryCommodityConfirmed: !!explicit, commodities };
}

/** Which admin-only fields a request body is trying to set. */
function attemptedAdminFields(body) {
  return ADMIN_ONLY_FIELDS.filter(field => body[field] !== undefined);
}

/**
 * Decides whether an edit is allowed and, if so, what it changes. Nothing is
 * mutated here — the caller applies `changes` — so a rejected edit cannot have
 * left a half-written record behind.
 *
 * @param {object} args
 * @param {object} args.body         the request body
 * @param {boolean} args.isOwner     the actor owns the project
 * @param {boolean} args.isAdmin     the actor is an administrator
 * @returns {{ ok: true, changes: object, changedFields: string[] }
 *          | { ok: false, status: number, error: string }}
 */
function planProjectEdit({ body = {}, isOwner = false, isAdmin = false, currentCommodities = [] } = {}) {
  if (!isOwner && !isAdmin) {
    return { ok: false, status: 403, error: 'You can only edit your own projects.' };
  }

  // Refused outright rather than quietly dropped: a member who thinks they
  // changed the status should be told they did not.
  if (!isAdmin) {
    const attempted = attemptedAdminFields(body);
    if (attempted.length) {
      return {
        ok: false,
        status: 403,
        error: `Only an administrator can change: ${attempted.join(', ')}.`,
      };
    }
  }

  const allowed = isAdmin ? [...MEMBER_EDITABLE_FIELDS, ...ADMIN_ONLY_FIELDS] : MEMBER_EDITABLE_FIELDS;
  const changes = {};
  const changedFields = [];

  // Treat commodity edits as one atomic choice. The new edit forms send
  // a separate primary plus a comma-separated list of secondary codes.
  // Old callers can still submit an ordered array or comma-separated list.
  if (body.primaryCommodity !== undefined || body.secondaryCommodities !== undefined || body.commodities !== undefined) {
    const explicit = body.primaryCommodity !== undefined;
    const listed = clampList(body.commodities !== undefined ? body.commodities : currentCommodities);
    const primary = explicit ? body.primaryCommodity : listed[0];
    const secondary = body.secondaryCommodities !== undefined
      ? (Array.isArray(body.secondaryCommodities) ? body.secondaryCommodities : clampList(body.secondaryCommodities))
      : explicit ? listed : listed.slice(1);
    if (!primary && !secondary.length && !listed.length) {
      // Existing uncategorised records can still be edited without assigning
      // a commodity; the new-project route always requires one.
      changes.primaryCommodity = null;
      changes.commodities = [];
    } else {
      const result = normalizeSubmissionCommodities({ primaryCommodity: primary, secondaryCommodities: secondary });
      if (!result.ok) return { ok: false, status: 400, error: result.error };
      changes.primaryCommodity = result.commodities[0];
      changes.commodities = result.commodities;
    }
    changedFields.push('primaryCommodity', 'commodities');
  }

  for (const field of allowed) {
    if (field === 'commodities' || field === 'primaryCommodity') continue;
    if (body[field] === undefined) continue;

    if (field === 'dataRoomUrl') {
      const parsed = parseDataRoomUrl(body[field]);
      if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
      changes.dataRoomUrl = parsed.value;
      changedFields.push(field);
      continue;
    }

    if (field === 'archived') {
      changes.archived = body[field] === true || body[field] === 'true';
      changedFields.push(field);
      continue;
    }

    if (LIST_FIELDS.has(field)) {
      changes[field] = clampList(body[field]);
      changedFields.push(field);
      continue;
    }

    changes[field] = clampText(body[field], TEXT_MAX);
    changedFields.push(field);
  }

  return { ok: true, changes, changedFields };
}

module.exports = {
  MEMBER_EDITABLE_FIELDS,
  ADMIN_ONLY_FIELDS,
  parseDataRoomUrl,
  normalizeSubmissionCommodities,
  resolveProjectCommodityFields,
  planProjectEdit,
};
