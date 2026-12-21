'use strict';
// 前端畫面測試：以 Playwright 開啟 docs/，攔截所有送往 Supabase 的請求並以記憶體中的模擬資料回應
// （模擬資料套用與 RLS 相同的可見範圍規則）。資料庫端的權限另見 schema.test.js。
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

let chromium;
try { ({ chromium } = require('playwright')); } catch { /* 未安裝 Playwright */ }
if (!chromium) {
  test('前端畫面測試（未安裝 Playwright，略過）', { skip: true }, () => {});
  return;
}

const DOCS = path.join(__dirname, '..', 'docs');
const cfgSrc = fs.readFileSync(path.join(DOCS, 'config.js'), 'utf8');
const SUPABASE = cfgSrc.match(/supabaseUrl:\s*'([^']+)'/)[1];
const DOMAIN = cfgSrc.match(/emailDomain:\s*'([^']+)'/)[1];

/* ---------- 日期 ---------- */
function weekStart(d = new Date()) {
  const s = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(d);
  const x = new Date(s + 'T00:00:00Z');
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x.toISOString().slice(0, 10);
}
const THIS_WEEK = weekStart();
const addDaysStr = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const NEXT_WEEK = addDaysStr(THIS_WEEK, 7);
const LAST_WEEK = (() => { const x = new Date(THIS_WEEK + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() - 7); return x.toISOString().slice(0, 10); })();

/* ---------- 模擬資料 ---------- */
const U = {
  admin: '00000000-0000-4000-8000-00000000000a',
  boss: '00000000-0000-4000-8000-00000000000b',
  amy: '00000000-0000-4000-8000-00000000000c',
  bob: '00000000-0000-4000-8000-00000000000d',
};
const db = {
  departments: [{ id: 1, name: '北區業務部' }, { id: 2, name: '南區業務部' }],
  ranks: [
    { id: 1, name: '協理', seniority: 60, is_manager: true }, { id: 2, name: '經理', seniority: 50, is_manager: true },
    { id: 3, name: '副理', seniority: 40, is_manager: false }, { id: 4, name: '主任', seniority: 30, is_manager: false },
    { id: 5, name: '副主任', seniority: 20, is_manager: false }, { id: 6, name: '專員', seniority: 10, is_manager: false },
  ],
  profiles: [
    { id: U.admin, username: 'admin', name: '系統管理員', role: 'admin', rank_id: null, department_id: null, active: true, must_change_password: false, created_at: '2026-01-01T00:00:00Z' },
    { id: U.boss, username: 'boss', name: '王經理', role: 'user', rank_id: 2, department_id: 1, active: true, must_change_password: false, created_at: '2026-01-01T00:00:00Z' },
    { id: U.amy, username: 'amy', name: '陳小明', role: 'user', rank_id: 6, department_id: 1, active: true, must_change_password: false, created_at: '2026-01-01T00:00:00Z' },
    { id: U.bob, username: 'bob', name: '黃大偉', role: 'user', rank_id: 6, department_id: 2, active: true, must_change_password: true, created_at: new Date().toISOString() },
  ],
  manager_departments: [],
  report_stamps: [],
  review_levels: [],
  reports: [
    {
      id: 1, user_id: U.amy, week_start: LAST_WEEK, work_summary: '', customer_visits: '採購王課長',
      daily_work: ['拜訪大成科技<script>alert(1)</script>', '', '完成長興報價', '', '', '週六展覽', ''],
      sales_progress: '報價 35 萬', next_week_plan: '追蹤簽約', issues: '', status: 'submitted',
      submitted_at: new Date().toISOString(), updated_at: new Date().toISOString(), reviewed_at: null, reviewed_by: null, reviewer_name: '', review_comment: '',
    },
  ],
  review_logs: [],
  meeting_minutes: [],
  customers: [
    { id: 1, department_id: 1, name: '大成科技', aliases: ['大成'], contacts: ['林課長'], active: true },
    { id: 2, department_id: 2, name: '南方企業', aliases: [], contacts: [], active: true },
  ],
};
const rpcCalls = [];

const profileOf = (id) => db.profiles.find((p) => p.id === id);
const deptOf = (id) => db.departments.find((d) => d.id === id) || null;
const rankOf = (id) => db.ranks.find((r) => r.id === id) || null;
const isAdminUser = (uid) => { const p = profileOf(uid); return Boolean(p && p.active && p.role === 'admin'); };
// 所屬部門＋額外可查閱部門
const scopeOf = (uid) => { const p = profileOf(uid); return [p.department_id, ...db.manager_departments.filter((m) => m.user_id === uid).map((m) => m.department_id)].filter(Boolean); };
// 與 schema.sql 的 user_can_view 相同：同部門（含額外部門）且職級較低
function userCanView(v, t) {
  const pv = profileOf(v);
  const pt = profileOf(t);
  if (!pv || !pt || !pv.active || pv.role !== 'user' || pt.role !== 'user' || v === t || !pt.department_id) return false;
  return rankOf(pt.rank_id).seniority < rankOf(pv.rank_id).seniority && scopeOf(v).includes(pt.department_id);
}
const canViewUser = (uid, t) => isAdminUser(uid) || userCanView(uid, t);
// 主管權限（客戶名錄、週會紀錄）
function canReviewDept(uid, dept) {
  const me = profileOf(uid);
  if (!me || !me.active) return false;
  if (me.role === 'admin') return true;
  return Boolean(rankOf(me.rank_id) && rankOf(me.rank_id).is_manager && scopeOf(uid).includes(dept));
}
// 逐級核閱（與 schema.sql 的 review_chain / review_state 相同）
function reviewChain(author) {
  const seen = new Map();
  const only = db.review_levels.filter((l) => l.user_id === author).map((l) => l.rank_id);
  db.profiles.filter((v) => v.active && v.role === 'user' && userCanView(v.id, author)).forEach((v) => { const r = rankOf(v.rank_id); seen.set(r.id, r); });
  if (only.length) [...seen.keys()].forEach((k) => { if (!only.includes(k)) seen.delete(k); });
  return [...seen.values()].sort((a, b) => a.seniority - b.seniority);
}
function reviewState(rid) {
  const r = db.reports.find((x) => x.id === rid);
  const stamps = db.report_stamps.filter((x) => x.report_id === rid).sort((a, b) => a.seniority - b.seniority);
  // 尚未核閱的層級（各層級可隨時核閱）
  const pending = r.reviewed_at || r.status !== 'submitted' ? [] : reviewChain(r.user_id)
    .filter((c) => !stamps.some((x) => x.rank_id === c.id));
  const levels = [
    ...stamps.map((x) => ({ seniority: x.seniority, j: { rank_name: x.rank_name, stamped: true, admin: Boolean(x.is_admin), user_name: x.user_name, created_at: x.created_at, comment: x.comment } })),
    ...pending.map((c) => ({ seniority: c.seniority, j: { rank_name: c.name, stamped: false } })),
    ...(r.reviewed_at && !stamps.length ? [{ seniority: 0, j: { rank_name: '查閱', stamped: true, admin: false, user_name: r.reviewer_name, created_at: r.reviewed_at, comment: r.review_comment } }] : []),
  ].sort((a, b) => a.seniority - b.seniority).map((x) => x.j);
  return { r, stamps, complete: Boolean(r.reviewed_at), levels, next: pending[0] || null, top: stamps.length ? stamps[stamps.length - 1] : null };
}
function reviewStatesFor(ids, uid) {
  const me = profileOf(uid);
  return ids.map((id) => db.reports.find((x) => x.id === id)).filter((r) => r
    && ((r.user_id === uid && me.active) || (r.status === 'submitted' && canViewUser(uid, r.user_id))))
    .map((r) => {
      const st = reviewState(r.id);
      return {
        report_id: r.id, complete: st.complete, levels: st.levels, next_rank_name: st.next ? st.next.name : null,
        can_stamp: !st.complete && r.status === 'submitted' && reviewChain(r.user_id).some((c) => c.id === me.rank_id)
          && !st.stamps.some((x) => x.rank_id === me.rank_id) && userCanView(uid, r.user_id) && !st.stamps.some((x) => x.user_id === uid),
        can_withdraw: !isAdminUser(uid) && (st.stamps.some((x) => x.user_id === uid && !x.is_admin) || (!st.stamps.length && st.complete && r.reviewed_by === uid)),
        is_admin: isAdminUser(uid),
      };
    });
}
// 與 schema.sql 的 RLS 政策相同的可見範圍
function visible(table, uid) {
  const me = profileOf(uid);
  const ok = me && me.active;
  switch (table) {
    case 'departments': return ok ? db.departments : [];
    case 'ranks': return ok ? db.ranks : [];
    case 'review_levels': return ok ? db.review_levels.filter((l) => me.role === 'admin' || l.user_id === uid) : [];
    case 'profiles': return db.profiles.filter((p) => p.id === uid || canViewUser(uid, p.id))
      .map((p) => ({ ...p, department: deptOf(p.department_id), rank: rankOf(p.rank_id) }));
    case 'manager_departments': return db.manager_departments.filter((m) => (m.user_id === uid && ok) || (ok && me.role === 'admin'));
    case 'reports': return db.reports.filter((r) => (r.user_id === uid && ok) || (r.status === 'submitted' && canViewUser(uid, r.user_id)))
      .map((r) => { const a = profileOf(r.user_id); return { ...r, author: { name: a.name, role: a.role, department_id: a.department_id, department: deptOf(a.department_id), rank: rankOf(a.rank_id) } }; });
    case 'meeting_minutes': return ok ? db.meeting_minutes.filter((m) => canReviewDept(uid, m.department_id)
      || (me.department_id === m.department_id && (m.published_at || m.recorder_id === uid))) : [];
    case 'review_logs': return db.review_logs.filter((l) => visible('reports', uid).some((r) => r.id === l.report_id));
    // 與 schema.sql 相同：所屬部門＋額外可查閱部門；管理員全部
    case 'customers': return ok ? db.customers.filter((c) => me.role === 'admin' || scopeOf(uid).includes(c.department_id)) : [];
    default: return [];
  }
}
function applyQuery(rows, params) {
  let out = rows;
  for (const [k, v] of params) {
    if (['select', 'order', 'limit', 'offset'].includes(k)) continue;
    if (k === 'and' || k === 'or') throw new Error('mock 不支援的條件：' + k);
    const get = (r) => k.split('.').reduce((o, p) => (o == null ? o : o[p]), r);
    const vals = (s) => s.replace(/^\(|\)$/g, '').split(',').map((x) => x.replace(/^"|"$/g, ''));
    let f;
    if (v.startsWith('eq.')) f = (r) => String(get(r)) === v.slice(3);
    else if (v.startsWith('neq.')) f = (r) => String(get(r)) !== v.slice(4);
    else if (v.startsWith('lt.')) f = (r) => String(get(r)) < v.slice(3);
    else if (v.startsWith('gte.')) f = (r) => String(get(r)) >= v.slice(4);
    else if (v.startsWith('lte.')) f = (r) => String(get(r)) <= v.slice(4);
    else if (v.startsWith('in.')) f = (r) => vals(v.slice(3)).includes(String(get(r)));
    else if (v === 'is.null') f = (r) => get(r) == null;
    else if (v === 'not.is.null') f = (r) => get(r) != null;
    else throw new Error('mock 不支援的條件：' + k + '=' + v);
    out = out.filter(f);
  }
  const order = params.get('order');
  if (order) {
    const [col, dir] = order.split('.');
    out = [...out].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : String(a[col]) > String(b[col]) ? 1 : 0) * (dir === 'desc' ? -1 : 1));
  }
  if (params.get('offset')) out = out.slice(Number(params.get('offset')));
  if (params.get('limit')) out = out.slice(0, Number(params.get('limit')));
  return out;
}

// 與 schema.sql 的 customer_mentions 相同的比對規則
function mentions(ids, uid) {
  const out = [];
  for (const c of visible('customers', uid).filter((x) => ids.includes(x.id))) {
    const terms = [c.name, ...c.aliases].map((t) => t.toLowerCase());
    const has = (t) => terms.some((x) => String(t || '').toLowerCase().includes(x));
    for (const r of visible('reports', uid).filter((x) => x.status === 'submitted')) {
      const a = profileOf(r.user_id);
      if (a.department_id !== c.department_id) continue;
      const base = { customer_id: c.id, report_id: r.id, week_start: r.week_start, author_id: a.id, author_name: a.name };
      const days = (r.daily_work || []).map((t, i) => ({ t, i })).filter((d) => d.t && has(d.t));
      if (days.length) days.forEach((d) => out.push({ ...base, day_index: d.i, record_date: addDaysStr(r.week_start, d.i), field: 'daily', content: d.t }));
      else if (has(r.customer_visits)) out.push({ ...base, day_index: null, record_date: r.week_start, field: 'customer_visits', content: r.customer_visits });
      else if (has(r.work_summary)) out.push({ ...base, day_index: null, record_date: r.week_start, field: 'work_summary', content: r.work_summary });
    }
  }
  return out;
}
class RpcError extends Error {}
function rpc(fn, args, uid) {
  rpcCalls.push({ fn, args, uid });
  const me = profileOf(uid);
  const now = new Date().toISOString();
  switch (fn) {
    case 'save_report': {
      if (args.p_daily_entries) {
        args.p_daily_work = args.p_daily_entries.map((d) => d.map((e) => (!e.customer && !e.contact ? e.content
          : `${e.customer}${e.contact ? `（${e.contact}）` : ''}${e.content ? `：${e.content}` : ''}`)).join('\n'));
      }
      if (args.p_id) {
        const r = db.reports.find((x) => x.id === args.p_id);
        Object.assign(r, { work_summary: args.p_work_summary, daily_work: args.p_daily_work, daily_entries: args.p_daily_entries || [], status: args.p_submit ? 'submitted' : 'draft', submitted_at: args.p_submit ? (r.submitted_at || now) : null, updated_at: now });
        return r.id;
      }
      const id = Math.max(...db.reports.map((x) => x.id)) + 1;
      db.reports.push({ id, user_id: uid, week_start: args.p_week, work_summary: args.p_work_summary, daily_work: args.p_daily_work, daily_entries: args.p_daily_entries || [], customer_visits: args.p_customer_visits, sales_progress: args.p_sales_progress, next_week_plan: args.p_next_week_plan, issues: args.p_issues, status: args.p_submit ? 'submitted' : 'draft', submitted_at: args.p_submit ? now : null, updated_at: now, reviewed_at: null, reviewed_by: null, reviewer_name: '', review_comment: '' });
      return id;
    }
    case 'report_review_states': return reviewStatesFor(args.p_ids, uid);
    case 'my_review_queue': return reviewStatesFor(db.reports.filter((r) => r.status === 'submitted' && !r.reviewed_at && r.user_id !== uid).map((r) => r.id), uid)
      .filter((st) => st.can_stamp || (st.is_admin && !st.complete && !st.next_rank_name)).map((st) => st.report_id);
    case 'review_report': {
      const r = db.reports.find((x) => x.id === args.p_id);
      if (!r || r.status !== 'submitted' || r.user_id === uid || !canViewUser(uid, r.user_id)) throw new RpcError('週報不存在，或您沒有權限查閱。');
      const st = reviewState(r.id);
      const admin = isAdminUser(uid);
      const comment = (args.p_comment || '').trim();
      if (args.p_action === 'review') {
        if (st.complete) throw new RpcError('這份週報已完成核閱。');
        if (!admin && !reviewChain(r.user_id).some((c) => c.id === me.rank_id)) throw new RpcError('您的職級不是這份週報的核閱層級。');
        if (!admin && st.stamps.some((x) => x.rank_id === me.rank_id)) throw new RpcError('您的職級已有人核閱過這份週報。');
        if (!admin && st.stamps.some((x) => x.user_id === uid)) throw new RpcError('您已核閱過這份週報（每人只能核閱一個層級）。');
        const rank = admin ? null : rankOf(me.rank_id);
        db.report_stamps.push({ report_id: r.id, rank_id: rank ? rank.id : null, is_admin: admin, rank_name: rank ? rank.name : '系統管理員', seniority: rank ? rank.seniority : 1e6, user_id: uid, user_name: me.name, comment, created_at: now });
        if (comment) r.review_comment = comment;
        if (admin || !reviewState(r.id).next) Object.assign(r, { reviewed_at: now, reviewed_by: uid, reviewer_name: me.name });
      } else if (args.p_action === 'unreview') {
        if (admin) db.report_stamps = db.report_stamps.filter((x) => x.report_id !== r.id);
        else if (st.stamps.some((x) => x.user_id === uid && !x.is_admin)) db.report_stamps = db.report_stamps.filter((x) => !(x.report_id === r.id && x.user_id === uid));
        else throw new RpcError('您還沒有核閱這份週報，沒有可撤回的核閱。');
        Object.assign(r, { reviewed_at: null, reviewed_by: null, reviewer_name: '' });
      } else if (args.p_action === 'comment') {
        const mine = st.stamps.find((x) => x.user_id === uid);
        if (!comment) throw new RpcError('請輸入主管意見。');
        if (!mine) throw new RpcError('請先核閱，再更新意見。');
        mine.comment = comment;
        r.review_comment = comment;
      }
      db.review_logs.push({ id: db.review_logs.length + 1, report_id: r.id, user_name: me.name, action: { review: 'reviewed', unreview: 'unreviewed', comment: 'commented' }[args.p_action], comment, created_at: now });
      return null;
    }
    case 'change_my_password': me.must_change_password = false; return null;
    case 'admin_save_user': return args.p_id || '00000000-0000-4000-8000-0000000000ff';
    case 'admin_set_review_levels':
      if (!isAdminUser(uid)) throw new RpcError('沒有權限。');
      db.review_levels = db.review_levels.filter((l) => l.user_id !== args.p_user_id).concat((args.p_rank_ids || []).map((r) => ({ user_id: args.p_user_id, rank_id: r })));
      return null;
    case 'admin_save_department': return 9;
    case 'review_reports': {
      let n = 0;
      for (const id of args.p_ids) {
        const [st] = reviewStatesFor([id], uid);
        if (st && (st.can_stamp || (st.is_admin && !st.complete && !st.next_rank_name))) { rpc('review_report', { p_id: id, p_action: 'review', p_comment: '' }, uid); n += 1; }
      }
      return n;
    }
    case 'admin_save_rank': {
      if (!isAdminUser(uid)) throw new RpcError('沒有權限。');
      const name = args.p_name.trim();
      if (db.ranks.some((r) => r.name === name && r.id !== args.p_id)) throw new RpcError('職級名稱已存在。');
      if (args.p_id) { Object.assign(db.ranks.find((r) => r.id === args.p_id), { name, is_manager: args.p_is_manager }); return args.p_id; }
      const id = Math.max(...db.ranks.map((r) => r.id)) + 1;
      db.ranks.push({ id, name, seniority: Math.min(...db.ranks.map((r) => r.seniority)) - 10, is_manager: args.p_is_manager });
      return id;
    }
    case 'admin_move_rank': {
      const sorted = [...db.ranks].sort((a, b) => a.seniority - b.seniority);
      const i = sorted.findIndex((r) => r.id === args.p_id);
      const other = sorted[i + (args.p_up ? 1 : -1)];
      if (!other) throw new RpcError(args.p_up ? '已經是最高職級。' : '已經是最低職級。');
      [sorted[i].seniority, other.seniority] = [other.seniority, sorted[i].seniority];
      return null;
    }
    case 'admin_delete_rank': {
      if (db.profiles.some((p) => p.rank_id === args.p_id)) throw new RpcError('仍有人員是這個職級，請先調整這些人員的職級。');
      db.ranks = db.ranks.filter((r) => r.id !== args.p_id);
      return null;
    }
    case 'save_customer': {
      const name = args.p_name.trim();
      const terms = [name, ...args.p_aliases].map((t) => t.toLowerCase());
      const clash = db.customers.find((c) => c.id !== args.p_id && c.department_id === args.p_department_id
        && [c.name, ...c.aliases].some((t) => terms.includes(t.toLowerCase())));
      if (clash) throw new RpcError(`「${terms.find((t) => [clash.name, ...clash.aliases].map((x) => x.toLowerCase()).includes(t))}」已經是客戶「${clash.name}」的名稱或別名。`);
      if (args.p_id) {
        Object.assign(db.customers.find((c) => c.id === args.p_id), { name, aliases: args.p_aliases, active: args.p_active, department_id: args.p_department_id, ...(args.p_contacts ? { contacts: args.p_contacts } : {}) });
        return args.p_id;
      }
      const id = Math.max(...db.customers.map((c) => c.id)) + 1;
      db.customers.push({ id, department_id: args.p_department_id, name, aliases: args.p_aliases, contacts: args.p_contacts || [], active: true });
      return id;
    }
    case 'admin_delete_customer': {
      const c = visible('customers', uid).find((x) => x.id === args.p_id);
      if (!c) throw new RpcError('客戶不存在。');
      if (!canReviewDept(uid, c.department_id)) throw new RpcError('只有具主管權限的職級或系統管理員可以刪除客戶。');
      db.customers = db.customers.filter((x) => x.id !== args.p_id);
      return null;
    }
    case 'meeting_roster':
      return db.profiles.filter((p) => p.active && p.department_id === args.p_department_id)
        .map(({ id, name }) => ({ id, name }));
    case 'save_meeting_minutes': {
      const previous = db.meeting_minutes.find((m) => m.id === args.p_id);
      const manage = canReviewDept(uid, args.p_department_id);
      if (!previous && !manage && !(me.department_id === args.p_department_id && me.role === 'user' && args.p_recorder_id === uid)) throw new RpcError('您沒有權限新增此部門的週會紀錄。');
      if (args.p_publish && !manage) throw new RpcError('請由部門主管或系統管理員發布。');
      const meeting = {
        id: previous?.id ?? db.meeting_minutes.length + 1,
        department_id: args.p_department_id, meeting_date: args.p_meeting_date,
        recorder_id: args.p_recorder_id, recorder_name: profileOf(args.p_recorder_id).name,
        attendees: args.p_attendees, notes: args.p_notes,
        published_at: args.p_publish ? new Date().toISOString() : null,
        revision: (previous?.revision ?? 0) + 1,
      };
      if (previous) Object.assign(previous, meeting);
      else db.meeting_minutes.push(meeting);
      return meeting.id;
    }
    case 'admin_delete_report':
      if (!isAdminUser(uid)) throw new RpcError('只有系統管理員可以刪除週報。');
      if (!db.reports.some((r) => r.id === args.p_id)) throw new RpcError('週報不存在。');
      db.reports = db.reports.filter((r) => r.id !== args.p_id);
      db.report_stamps = db.report_stamps.filter((x) => x.report_id !== args.p_id);
      return null;
    case 'admin_delete_meeting':
      if (!db.meeting_minutes.some((m) => m.id === args.p_id)) throw new RpcError('週會紀錄不存在。');
      if (!canReviewDept(uid, db.meeting_minutes.find((m) => m.id === args.p_id).department_id)) throw new RpcError('只有系統管理員或具主管權限的人員可以刪除週會紀錄。');
      db.meeting_minutes = db.meeting_minutes.filter((m) => m.id !== args.p_id);
      return null;
    case 'customer_records':
      return mentions([args.p_customer_id], uid)
        .sort((a, b) => (a.record_date < b.record_date ? 1 : a.record_date > b.record_date ? -1 : b.report_id - a.report_id))
        .slice(args.p_offset, args.p_offset + args.p_limit);
    case 'customer_stats': {
      const g = {};
      for (const m of mentions(args.p_customer_ids, uid)) {
        const k = m.customer_id + '|' + m.author_id;
        g[k] = g[k] || { customer_id: m.customer_id, author_id: m.author_id, author_name: m.author_name, records: 0, last_date: '' };
        g[k].records += 1;
        if (m.record_date > g[k].last_date) g[k].last_date = m.record_date;
      }
      return Object.values(g);
    }
    default: return null;
  }
}

/* ---------- Supabase 模擬路由 ---------- */
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const tokenFor = (uid) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: uid, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
function uidFrom(req) {
  const a = req.headers()['authorization'] || '';
  try { return JSON.parse(Buffer.from(a.replace(/^Bearer /, '').split('.')[1], 'base64url')).sub; } catch { return null; }
}
async function handleSupabase(route) {
  const req = route.request();
  const url = new URL(req.url());
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': req.headers()['access-control-request-headers'] || '*',
    'access-control-allow-methods': 'GET,POST,PATCH,DELETE,HEAD,OPTIONS',
    'access-control-expose-headers': 'content-range',
  };
  const json = (status, body, extra = {}) => route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json', ...extra }, body: body === undefined ? '' : JSON.stringify(body) });
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });

  if (url.pathname === '/auth/v1/token') {
    const { email, password } = JSON.parse(req.postData() || '{}');
    const p = db.profiles.find((x) => `${x.username}@${DOMAIN}` === email);
    if (!p || password !== 'pass1234') return json(400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
    const user = { id: p.id, aud: 'authenticated', role: 'authenticated', email, app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() };
    return json(200, { access_token: tokenFor(p.id), token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'refresh-' + p.id, user });
  }
  if (url.pathname === '/auth/v1/user') {
    const uid = uidFrom(req);
    return json(200, { id: uid, aud: 'authenticated', role: 'authenticated', email: '', app_metadata: {}, user_metadata: {} });
  }
  if (url.pathname === '/auth/v1/logout') return route.fulfill({ status: 204, headers: cors });

  const uid = uidFrom(req);
  const m = url.pathname.match(/^\/rest\/v1\/(rpc\/)?(\w+)$/);
  if (!m) return json(404, { message: 'not found' });
  if (m[1]) {
    try {
      return json(200, rpc(m[2], JSON.parse(req.postData() || '{}'), uid));
    } catch (e) {
      if (e instanceof RpcError) return json(400, { code: 'P0001', message: e.message });
      throw e;
    }
  }
  // 與 PostgREST 相同：profiles↔departments、reports↔profiles、profiles↔ranks（經 review_levels）都有兩條關聯，嵌入時必須指定外鍵
  const select = url.searchParams.get('select') || '';
  if (/(^|[^!\w])(departments|profiles|ranks)\(/.test(select)) {
    return json(300, { code: 'PGRST201', message: 'Could not embed because more than one relationship was found' });
  }
  const rows = applyQuery(visible(m[2], uid), url.searchParams);
  if (req.method() === 'HEAD') return route.fulfill({ status: 200, headers: { ...cors, 'content-range': `*/${rows.length}` } });
  if ((req.headers()['accept'] || '').includes('vnd.pgrst.object')) {
    return rows.length === 1 ? json(200, rows[0]) : json(406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' });
  }
  return json(200, rows, { 'content-range': `0-${Math.max(rows.length - 1, 0)}/*` });
}

// 外部字型：預設回傳空白（測試不依賴網路）；REAL_FONTS=1 時以 curl 下載，供檢視設計截圖
const fontCache = new Map();
async function fontRoute(route) {
  const url = route.request().url();
  if (!process.env.REAL_FONTS) return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
  if (!fontCache.has(url)) {
    const ua = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
    fontCache.set(url, require('node:child_process').execFileSync('curl', ['-sS', '-m', '30', '-A', ua, url]));
  }
  return route.fulfill({ status: 200, contentType: url.includes('googleapis') ? 'text/css' : 'font/woff2', headers: { 'access-control-allow-origin': '*' }, body: fontCache.get(url) });
}
// 設計檢視用截圖（設定 SHOT_DIR 時才輸出）
async function shot(page, name) {
  if (!process.env.SHOT_DIR) return;
  await page.evaluate(() => Promise.all([document.fonts.ready, ...document.getAnimations().map((a) => a.finished)]));
  await page.screenshot({ path: path.join(process.env.SHOT_DIR, name + '.png'), fullPage: true });
}

/* ---------- 測試 ---------- */
let server, base, browser;
const errors = [];
test.before(async () => {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
  server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    const f = path.join(DOCS, p === '/' ? 'index.html' : p);
    fs.readFile(f, (e, d) => (e ? res.writeHead(404).end() : res.writeHead(200, { 'content-type': types[path.extname(f)] || 'text/plain' }).end(d)));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch();
});
test.after(async () => {
  await browser.close();
  server.close();
});

async function login(username, viewport) {
  const ctx = await browser.newContext({ viewport: viewport || { width: 1280, height: 800 } });
  await ctx.route(SUPABASE + '/**', handleSupabase);
  await ctx.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, fontRoute);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${username}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${username}: ${m.text()}`); });
  page.on('dialog', (d) => d.accept());
  await page.goto(base);
  await page.waitForSelector('input[name=username]');
  await page.fill('input[name=username]', username);
  await page.fill('input[name=password]', 'pass1234');
  await page.click('button.btn-primary');
  return page;
}

test('未登入導向登入頁、密碼錯誤顯示訊息', async () => {
  const ctx = await browser.newContext();
  await ctx.route(SUPABASE + '/**', handleSupabase);
  await ctx.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, fontRoute);
  const page = await ctx.newPage();
  await page.goto(base + '#/review');
  await page.waitForSelector('input[name=username]');
  assert.match(page.url(), /#\/login\?next=%2Freview/);
  assert.strictEqual(await page.textContent('.login h1'), '工作週報系統');
  assert.strictEqual(await page.title(), '工作週報系統');
  await shot(page, 'd-login');
  await page.fill('input[name=username]', 'amy');
  await page.fill('input[name=password]', 'wrong');
  await page.click('button.btn-primary');
  await page.waitForSelector('.alert-error');
  assert.match(await page.textContent('.alert-error'), /帳號或密碼錯誤/);
  await ctx.close();
});

test('主管：查閱名單 → 檢視週報 → 核閱', async () => {
  const page = await login('boss');
  await page.waitForSelector('.stats');
  assert.match(page.url(), /#\/review$/);
  await shot(page, 'd-review');
  const body = await page.textContent('main');
  assert.match(body, /陳小明/);
  assert.doesNotMatch(body, /黃大偉/, '其他部門人員不應出現');

  assert.match(await page.textContent('.pending-pill'), /待我核閱：1 份/);
  await page.goto(base + '#/review?week=all&status=mine');
  await page.waitForSelector('a.btn-sm[href^="#/reports/1"]');
  assert.match(await page.textContent('tbody tr'), /陳小明\s*專員[\s\S]*待我核閱/);
  assert.match(await page.textContent('td.summary'), /^一：拜訪大成科技/);
  await page.click('a.btn-sm[href^="#/reports/1"]');
  await page.waitForSelector('[data-review]');
  // XSS：週報內容必須以文字顯示
  assert.match(await page.textContent('.report-body'), /<script>alert\(1\)<\/script>/);
  assert.strictEqual(await page.$('.report-body script'), null);
  assert.match(await page.textContent('.daily-view'), /週三[\s\S]*完成長興報價[\s\S]*週六[\s\S]*週六展覽/);
  // 簽核欄：輪到經理（虛線圈）
  assert.match(await page.textContent('.signoff'), /經理\s*待核閱/);
  assert.match(await page.textContent('[data-review] button.btn-primary'), /核閱（經理）/);

  await page.fill('textarea[name=comment]', '做得好');
  await page.click('button[value=review]');
  await page.waitForSelector('.review-box.is-reviewed');
  assert.match(await page.textContent('.alert-success'), /已完成核閱/);
  assert.match(await page.textContent('.signoff .seal'), /經理[\s\S]*王經理/);
  assert.match(await page.textContent('.timeline'), /王經理 核閱：做得好/);
  assert.deepStrictEqual(rpcCalls.filter((c) => c.fn === 'review_report').at(-1), { fn: 'review_report', args: { p_id: 1, p_action: 'review', p_comment: '做得好' }, uid: U.boss });
  // 核閱後：只能撤回或更新自己的意見
  assert.ok(await page.$('[data-review] button[value=unreview]'));
  await shot(page, 'ui-report-view');
  await page.context().close();
});

test('業務：看到查閱結果、填寫本週週報並提交', async () => {
  const page = await login('amy');
  await page.waitForSelector('.highlight');
  assert.match(page.url(), /#\/reports$/);
  await shot(page, 'd-mine');
  assert.match(await page.textContent('table'), /已查閱/);
  assert.match(await page.textContent('table'), /做得好/);
  assert.strictEqual(await page.$('a[href="#/review"]'), null, '業務不應看到查閱選單');

  await page.click(`a[href="#/reports/new?week=${THIS_WEEK}"]`);
  await page.waitForSelector('.day-block[data-day="0"] textarea[name=content]');
  // 週一～週五直接顯示、週末收合；欄位標示日期
  assert.match(await page.textContent('[data-day-label="0"]'), new RegExp('週一 ' + THIS_WEEK.slice(5).replace('-', '/')));
  assert.strictEqual(await page.isVisible('.day-block[data-day="4"] textarea[name=content]'), true);
  assert.strictEqual(await page.isVisible('.day-block[data-day="6"] textarea[name=content]'), false);
  assert.strictEqual(await page.$('textarea[name=work_summary]'), null, '新週報不顯示舊版欄位');
  assert.match(await page.textContent('.prev-plan'), /追蹤簽約/);
  await page.click('button[value=submit]');
  await page.waitForSelector('[data-error] .alert-error'); // 未填內容
  const D0 = '.day-block[data-day="0"]';
  await page.fill(`${D0} textarea[name=content]`, '拜訪三家客戶');
  // 同一天新增第二筆：客戶＋聯絡人
  await page.click(`${D0} [data-add-entry]`);
  assert.strictEqual(await page.$$eval(`${D0} .entry`, (e) => e.length), 2);
  await page.fill(`${D0} .entry:nth-child(2) [name=customer]`, '星辰企業');
  await page.fill(`${D0} .entry:nth-child(2) [name=contact]`, '王經理');
  await page.fill(`${D0} .entry:nth-child(2) textarea[name=content]`, '說明新方案');
  // 新增後刪除的一筆不會送出
  await page.click(`${D0} [data-add-entry]`);
  await page.fill(`${D0} .entry:nth-child(3) textarea[name=content]`, '要刪掉的');
  await page.click(`${D0} .entry:nth-child(3) [data-remove-entry]`);
  assert.strictEqual(await page.$$eval(`${D0} .entry`, (e) => e.length), 2);
  await page.fill('.day-block[data-day="2"] textarea[name=content]', '準備報價');
  await page.click('details.weekend summary');
  await page.fill('.day-block[data-day="6"] textarea[name=content]', '週日拜訪');
  await shot(page, 'ui-daily-form');
  await page.click('button[value=submit]');
  await page.waitForSelector('.report-body');
  const call = rpcCalls.filter((c) => c.fn === 'save_report').at(-1);
  const only = (content) => [{ customer: '', contact: '', content }];
  assert.deepStrictEqual({ p_id: call.args.p_id, p_week: call.args.p_week, p_submit: call.args.p_submit, p_work_summary: call.args.p_work_summary, p_daily_entries: call.args.p_daily_entries },
    { p_id: null, p_week: THIS_WEEK, p_submit: true, p_work_summary: '',
      p_daily_entries: [[...only('拜訪三家客戶'), { customer: '星辰企業', contact: '王經理', content: '說明新方案' }], [], only('準備報價'), [], [], [], only('週日拜訪')] });
  // 檢視頁：平日都列出、週末只列出有內容的那天
  const view = await page.textContent('.daily-view');
  assert.match(view, /週一[\s\S]*拜訪三家客戶[\s\S]*星辰企業[\s\S]*聯絡人：王經理[\s\S]*說明新方案[\s\S]*週二[\s\S]*未填寫[\s\S]*週三[\s\S]*準備報價/);
  assert.match(view, /週日[\s\S]*週日拜訪/);
  assert.doesNotMatch(view, /週六/);
  await shot(page, 'd-entries-view');
  assert.match(await page.textContent('main'), /待核閱/);

  await page.goto(base + '#/admin/users');
  await page.waitForSelector('h1:has-text("權限不足")');
  await page.context().close();
});

test('首次登入強制變更密碼', async () => {
  const page = await login('bob');
  await page.waitForSelector('input[name=current]');
  assert.match(page.url(), /#\/password$/);
  await page.fill('input[name=current]', 'pass1234');
  await page.fill('input[name=password]', 'newpass123');
  await page.fill('input[name=confirm]', 'different1');
  await page.click('form[data-form] button');
  await page.waitForSelector('[data-error] .alert-error');
  await page.fill('input[name=confirm]', 'newpass123');
  await page.click('form[data-form] button');
  await page.waitForSelector('.highlight');
  assert.match(page.url(), /#\/reports$/);
  await page.context().close();
});

test('繳交統計：管理員看全部部門、數字正確', async () => {
  const page = await login('admin');
  await page.waitForSelector('.stats');
  await page.click('a[href="#/stats"]');
  await page.waitForSelector('h1:has-text("繳交統計")');
  assert.match(await page.textContent('.page-head .muted'), /共 8 週/); // 預設近 8 週
  await page.goto(base + '#/stats?weeks=4');
  await page.waitForSelector('.page-head .muted:has-text("共 4 週")');
  // 近 4 週：陳小明 前兩週未繳、上週已查閱（逾期提交）、本週待查閱 → 2/4；
  // 王經理 前三週未繳、本週進行中 → 0/3；黃大偉 本週才建立 → 0/0
  const deptRows = await page.$$eval('.stats-table:not(.grid) tbody tr', (trs) => trs.map((tr) => [...tr.cells].map((td) => td.textContent.trim())));
  assert.deepStrictEqual(deptRows, [
    ['北區業務部', '2', '7', '2', '5', '29%', '50%', '1', '50%'],
    ['南區業務部', '1', '0', '0', '0', '—', '—', '0', '—'],
  ]);
  const people = await page.$$eval('.stats-table.grid tbody tr', (trs) => trs.map((tr) => {
    const c = [...tr.cells];
    return [c[1].textContent.trim(), c.slice(2, 6).map((td) => (td.querySelector('.cell') || {}).className.replace('cell ', '').trim()), c[6].textContent.trim(), c[7].textContent.trim()];
  }));
  assert.deepStrictEqual(people, [
    ['王經理 經理', ['cell-bad', 'cell-bad', 'cell-bad', 'cell-muted'], '0／3', '0%'],
    ['陳小明 專員', ['cell-bad', 'cell-bad', 'cell-ok late', 'cell-warn'], '2／4', '50%'],
    ['黃大偉 專員', ['cell-na', 'cell-na', 'cell-na', 'cell-muted'], '0／0', '—'],
  ]);
  assert.match(await page.textContent('.stats'), /應繳份數[\s\S]*29%[\s\S]*未繳份數/);
  await shot(page, 'd-stats');
  // 點格子開啟週報，並能返回統計
  await page.click('.stats-table.grid a.cell-ok');
  await page.waitForSelector('.report-body');
  assert.match(await page.getAttribute('a.small.no-print', 'href'), /^#\/stats/);
  // 列印版面（橫向）可輸出 PDF
  await page.goto(base + '#/stats?weeks=4');
  await page.waitForSelector('.stats-table.grid');
  await page.emulateMedia({ media: 'print' });
  assert.strictEqual(await page.isVisible('.topbar'), false);
  assert.strictEqual(await page.isVisible('form[data-filters]'), false);
  const pdf = await page.pdf({ path: path.join(process.env.SHOT_DIR || '/tmp', 'sample-stats.pdf'), preferCSSPageSize: true, printBackground: true });
  assert.strictEqual(pdf.subarray(0, 4).toString(), '%PDF');
  await page.context().close();
});

test('繳交統計：主管只看到自己負責的部門；業務人員不能進入', async () => {
  const page = await login('boss');
  await page.waitForSelector('.stats');
  await page.goto(base + '#/stats?weeks=4');
  await page.waitForSelector('.stats-table.grid');
  const text = await page.textContent('main');
  assert.match(text, /陳小明/);
  assert.doesNotMatch(text, /黃大偉|南區業務部/);
  assert.strictEqual(await page.$$eval('select[name=dept] option', (o) => o.length), 2); // 全部部門 + 北區
  await page.context().close();

  const staff = await login('amy');
  await staff.waitForSelector('.highlight');
  assert.strictEqual(await staff.$('a[href="#/stats"]'), null);
  await staff.goto(base + '#/stats');
  await staff.waitForSelector('h1:has-text("權限不足")');
  await staff.context().close();
});

test('列印：單份週報與整週批次列印、輸出 PDF', async () => {
  const page = await login('boss');
  await page.waitForSelector('.stats');
  await page.goto(base + '#/reports/1');
  await page.waitForSelector('[data-print]');
  // 按鈕會呼叫瀏覽器列印
  await page.evaluate(() => { window.__printed = 0; window.print = () => { window.__printed += 1; }; });
  await page.click('[data-print]');
  assert.strictEqual(await page.evaluate(() => window.__printed), 1);
  // 列印版面：隱藏選單與操作，顯示列印資訊
  await page.emulateMedia({ media: 'print' });
  assert.strictEqual(await page.isVisible('.topbar'), false);
  assert.strictEqual(await page.isVisible('[data-print]'), false);
  assert.strictEqual(await page.isVisible('.print-meta'), true);
  assert.match(await page.textContent('.print-meta'), /工作週報系統[\s\S]*列印人：王經理/);
  assert.strictEqual(await page.isVisible('.daily-view'), true);
  assert.strictEqual(await page.isVisible('.review-box'), true);
  const pdf1 = await page.pdf({ path: path.join(process.env.SHOT_DIR || '/tmp', 'sample-report.pdf'), preferCSSPageSize: true, printBackground: true });
  assert.strictEqual(pdf1.subarray(0, 4).toString(), '%PDF');
  await page.emulateMedia({ media: 'screen' });

  // 週報查閱 → 列印上週週報
  await page.goto(base + `#/review?week=${LAST_WEEK}`);
  await page.waitForSelector('.section-title-row');
  await page.click('a[href^="#/print"]');
  await page.waitForSelector('h1:has-text("列印週報")');
  assert.strictEqual(await page.$$eval('.print-report', (a) => a.length), 1);
  assert.match(await page.textContent('.print-report'), /陳小明 的週報[\s\S]*經理[\s\S]*王經理[\s\S]*拜訪大成科技[\s\S]*已完成核閱/);
  const pdf2 = await page.pdf({ path: path.join(process.env.SHOT_DIR || '/tmp', 'sample-batch.pdf'), preferCSSPageSize: true, printBackground: true });
  assert.strictEqual(pdf2.subarray(0, 4).toString(), '%PDF');
  await page.context().close();
});

test('客戶：填寫週報時的輸入建議、過往紀錄與新增客戶', async () => {
  const page = await login('amy');
  await page.waitForSelector('.highlight');
  await page.goto(base + `#/reports/new?week=${NEXT_WEEK}`);
  await page.waitForSelector('[data-cust-panel]');
  assert.match(await page.textContent('[data-cust-list]'), /寫到名錄中的客戶時/);

  // 輸入別名「大成」→ 建議「大成科技」（不會出現別部門的「南方企業」）→ Enter 補成正式名稱
  await page.click('.day-block[data-day="1"] textarea[name=content]');
  await page.keyboard.type('下午去大成');
  await page.waitForSelector('.suggest:not([hidden]) .suggest-item');
  const items = await page.$$eval('.suggest:not([hidden]) .suggest-item', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
  assert.match(items[0], /^大成科技\s*別名：大成$/);
  assert.match(items.at(-1), /新增「大成」到客戶名錄/);
  assert.ok(!items.some((t) => t.includes('南方企業')));
  await page.keyboard.press('Enter');
  assert.strictEqual(await page.inputValue('.day-block[data-day="1"] textarea[name=content]'), '下午去大成科技');
  // 客戶欄：名錄建議；填了客戶（別名也可）後，聯絡人欄建議這家客戶的聯絡人
  const D0 = '.day-block[data-day="0"]';
  assert.deepStrictEqual(await page.$$eval('#dl-customers option', (o) => o.map((x) => x.value)), ['大成科技']);
  await page.fill(`${D0} [name=customer]`, '大成');
  assert.deepStrictEqual(await page.$$eval(`${D0} datalist[id^=dl-contacts] option`, (o) => o.map((x) => x.value)), ['林課長']);
  await page.fill(`${D0} [name=customer]`, '不在名錄的公司');
  assert.deepStrictEqual(await page.$$eval(`${D0} datalist[id^=dl-contacts] option`, (o) => o.length), 0);
  await page.fill(`${D0} [name=customer]`, '');
  assert.strictEqual(await page.isVisible('.suggest'), false);

  // 面板列出提到的客戶，點選顯示過往紀錄（上週週報，客戶名稱標示）
  await page.waitForSelector('.chip[data-cid="1"]');
  await page.click('.chip[data-cid="1"]');
  await page.waitForSelector('.cust-records li');
  assert.match(await page.textContent('.cust-records'), /週一[\s\S]*陳小明[\s\S]*拜訪大成科技/);
  assert.strictEqual(await page.textContent('.cust-records mark'), '大成科技');
  assert.strictEqual(await page.getAttribute('.cust-records a', 'href'), '#/reports/1');
  await shot(page, 'd-cust-form');

  // 選取文字後「新增客戶到名錄」→ 自動帶入名稱
  await page.fill('textarea[name=customer_visits]', '長興企業洽談合約');
  await page.evaluate(() => { const t = document.querySelector('textarea[name=customer_visits]'); t.focus(); t.setSelectionRange(0, 4); });
  await page.click('[data-cust-add]');
  await page.waitForSelector('dialog.customer-dialog[open]');
  assert.strictEqual(await page.inputValue('dialog input[name=name]'), '長興企業');
  await page.fill('dialog input[name=aliases]', '長興、 長興');
  await page.click('dialog button.btn-primary');
  await page.waitForSelector('.chip:has-text("長興企業")');
  assert.deepStrictEqual(rpcCalls.at(-1).args, { p_id: null, p_department_id: 1, p_name: '長興企業', p_aliases: ['長興', '長興'], p_active: true, p_contacts: [] });

  // 名稱或別名重複：顯示資料庫回傳的說明（瀏覽器會記錄這一次預期中的 400 錯誤）
  const before = errors.length;
  await page.click('[data-cust-add]');
  await page.fill('dialog input[name=name]', '大成');
  await page.click('dialog button.btn-primary');
  await page.waitForSelector('dialog .alert-error');
  assert.match(await page.textContent('dialog .alert-error'), /「大成」已經是客戶「大成科技」/);
  const expected = errors.splice(before);
  assert.deepStrictEqual(expected, ['amy: Failed to load resource: the server responded with a status of 400 (Bad Request)']);
  await page.click('dialog [data-cancel]');
  assert.strictEqual(await page.$('dialog'), null);
  await page.context().close();
});

test('客戶頁：搜尋、統計、紀錄與權限', async () => {
  const page = await login('boss');
  await page.waitForSelector('.stats');
  await page.click('a[href="#/customers"]');
  await page.waitForSelector('h1:has-text("客戶")');
  const table = await page.textContent('table');
  assert.match(table, /大成科技[\s\S]*長興企業/);
  assert.doesNotMatch(table, /南方企業/, '看不到別部門的客戶');
  assert.strictEqual(await page.$$eval('[data-edit]', (b) => b.length), 2, '主管可編輯負責部門的客戶');
  assert.strictEqual(await page.$$eval('[data-del-cust]', (b) => b.length), 2, '主管可刪除負責部門的客戶');
  // 主管刪除負責部門的客戶（確認後）
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => d.accept());
  await page.click('[data-del-cust="3"]');
  await page.waitForSelector('.alert-success');
  assert.match(await page.textContent('.alert-success'), /已刪除客戶「長興企業」/);
  assert.doesNotMatch(await page.textContent('table'), /長興企業/);
  assert.deepStrictEqual(rpcCalls.filter((c) => c.fn === 'admin_delete_customer'), [{ fn: 'admin_delete_customer', args: { p_id: 3 }, uid: U.boss }]);

  // 搜尋別名 → Enter 進入客戶頁
  await page.fill('#cust-q', '大成');
  await page.waitForSelector('.cust-results:not([hidden]) .suggest-item');
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-records] li');
  assert.match(page.url(), /#\/customers\?id=1$/);
  assert.match(await page.textContent('.cust-stats'), /1\s*紀錄次數[\s\S]*最後紀錄日期[\s\S]*接觸人員：陳小明 1/);
  assert.match(await page.textContent('[data-records]'), /週一[\s\S]*陳小明[\s\S]*每日工作內容[\s\S]*拜訪大成科技/);
  assert.strictEqual(await page.isVisible('[data-more]'), false);
  await shot(page, 'd-customer');

  // 編輯客戶（主管）
  await page.click('[data-edit]');
  await page.fill('dialog input[name=aliases]', '大成、DC電子');
  await page.click('dialog button.btn-primary');
  await page.waitForSelector('.alert-success');
  assert.deepStrictEqual(rpcCalls.filter((c) => c.fn === 'save_customer').at(-1).args, { p_id: 1, p_department_id: 1, p_name: '大成科技', p_aliases: ['大成', 'DC電子'], p_active: true, p_contacts: ['林課長'] });
  assert.match(await page.textContent('.page-head'), /聯絡人：林課長/);
  assert.match(await page.textContent('.page-head .muted'), /別名：大成、DC電子/);

  // 開啟週報後可返回客戶頁
  await page.click('[data-records] a');
  await page.waitForSelector('.report-body');
  assert.strictEqual(await page.getAttribute('a.small.no-print', 'href'), '#/customers?id=1');
  await page.context().close();

  // 業務人員：看得到名錄、可以新增，但不能編輯
  const staff = await login('amy');
  await staff.waitForSelector('.highlight');
  await staff.goto(base + '#/customers');
  await staff.waitForSelector('h1:has-text("客戶")');
  assert.strictEqual(await staff.$('[data-edit]'), null);
  assert.strictEqual(await staff.$('[data-del-cust]'), null, '業務不能刪除客戶');
  assert.ok(await staff.$('[data-add]'));
  await staff.goto(base + '#/customers?id=2');
  await staff.waitForSelector('h1:has-text("找不到客戶")'); // 別部門的客戶
  await staff.context().close();

  // 系統管理員：看得到所有部門的客戶，並標示部門
  const adm = await login('admin');
  await adm.waitForSelector('.stats');
  await adm.goto(base + '#/customers');
  await adm.waitForSelector('h1:has-text("客戶")');
  assert.match(await adm.textContent('table'), /南方企業[\s\S]*南區業務部/);
  // 系統管理員刪除客戶（確認後）
  let confirmText = '';
  adm.removeAllListeners('dialog');
  adm.on('dialog', (d) => { confirmText = d.message(); d.accept(); });
  await adm.click('[data-del-cust="2"]');
  await adm.waitForSelector('.alert-success');
  assert.match(confirmText, /確定刪除客戶「南方企業」[\s\S]*週報內容不會刪除/);
  assert.match(await adm.textContent('.alert-success'), /已刪除客戶「南方企業」/);
  assert.doesNotMatch(await adm.textContent('table'), /南方企業/);
  assert.deepStrictEqual(rpcCalls.filter((c) => c.fn === 'admin_delete_customer').at(-1), { fn: 'admin_delete_customer', args: { p_id: 2 }, uid: U.admin });
  // 取消確認時不會刪除
  adm.removeAllListeners('dialog');
  adm.on('dialog', (d) => d.dismiss());
  await adm.click('[data-del-cust="1"]');
  assert.strictEqual(rpcCalls.filter((c) => c.fn === 'admin_delete_customer').length, 2, '取消後沒有刪除');
  assert.match(await adm.textContent('table'), /大成科技/);
  await adm.context().close();
});

test('管理員：人員列表、人員表單、部門管理', async () => {
  const page = await login('admin');
  await page.waitForSelector('.stats');
  await page.click('a[href="#/admin/users"]');
  await page.waitForSelector('h1:has-text("人員與權限")');
  const text = await page.textContent('table');
  for (const n of ['王經理', '陳小明', '黃大偉', '系統管理員']) assert.match(text, new RegExp(n));
  await shot(page, 'ui-users');

  assert.match(text, /王經理[\s\S]*經理[\s\S]*陳小明[\s\S]*專員/);

  // 人員表單：帳號類型＋職級＋額外可查閱部門
  await page.click(`a[href="#/admin/users/${U.boss}"]`);
  await page.waitForSelector('select[name=rank_id]');
  assert.strictEqual(await page.inputValue('select[name=role]'), 'user');
  assert.strictEqual(await page.inputValue('select[name=rank_id]'), '2');
  assert.deepStrictEqual(await page.$$eval('select[name=rank_id] option', (o) => o.map((x) => x.textContent)),
    ['協理（主管權限）', '經理（主管權限）', '副理', '主任', '副主任', '專員']);
  assert.strictEqual(await page.isChecked('input[name=managed][value="2"]'), false);
  await page.selectOption('select[name=role]', 'admin');
  assert.strictEqual(await page.isVisible('select[name=rank_id]'), false);
  assert.strictEqual(await page.isVisible('input[name=managed][value="2"]'), false);
  await page.selectOption('select[name=role]', 'user');
  await page.selectOption('select[name=rank_id]', '1');
  await page.check('input[name=managed][value="2"]');
  await page.click('form[data-form] button.btn-primary');
  await page.waitForSelector('.alert-success');
  assert.deepStrictEqual(rpcCalls.filter((c) => c.fn === 'admin_save_user').at(-1).args,
    { p_id: U.boss, p_username: 'boss', p_name: '王經理', p_role: 'user', p_rank_id: 1, p_department_id: 1, p_extra_depts: [2], p_active: true, p_password: '' });

  // 職級管理（每個動作前先清掉舊訊息，確認等到的是這次動作的結果）
  const act = async (fn) => {
    await page.evaluate(() => document.querySelectorAll('.alert').forEach((e) => e.remove()));
    await fn();
    await page.waitForSelector('.alert-success');
  };
  const rankNames = () => page.$$eval('[data-rank] input[name=name]', (i) => i.map((x) => x.value));
  await page.click('a[href="#/admin/ranks"]');
  await page.waitForSelector('[data-rank]');
  assert.deepStrictEqual(await rankNames(), ['協理', '經理', '副理', '主任', '副主任', '專員']);
  assert.strictEqual(await page.isDisabled('[data-move="1"][data-up="1"]'), true, '最高職級不能再調高');
  assert.strictEqual(await page.isDisabled('[data-del-rank="2"]'), true, '有人員的職級不能刪除');
  await act(() => page.click('[data-move="3"][data-up="1"]'));
  assert.deepStrictEqual(await rankNames(), ['協理', '副理', '經理', '主任', '副主任', '專員']);
  await act(() => page.click('[data-move="3"][data-up="0"]'));
  assert.deepStrictEqual(await rankNames(), ['協理', '經理', '副理', '主任', '副主任', '專員']);
  await act(async () => {
    await page.fill('[data-rank="4"] input[name=name]', '資深主任');
    await page.check('[data-rank="4"] input[name=is_manager]');
    await page.click('[data-rank="4"] button');
  });
  assert.deepStrictEqual(rpcCalls.filter((c) => c.fn === 'admin_save_rank').at(-1).args, { p_id: 4, p_name: '資深主任', p_is_manager: true });
  await act(async () => {
    await page.fill('[data-create] input[name=name]', '實習生');
    await page.click('[data-create] button');
  });
  assert.strictEqual((await rankNames()).at(-1), '實習生');
  await act(() => page.click('[data-del-rank="7"]'));
  assert.strictEqual(await page.$('[data-rank="7"]'), null);
  await shot(page, 'd-ranks');
  // 還原名稱與主管權限，避免影響後續測試
  await act(async () => {
    await page.fill('[data-rank="4"] input[name=name]', '主任');
    await page.uncheck('[data-rank="4"] input[name=is_manager]');
    await page.click('[data-rank="4"] button');
  });

  await page.click('a[href="#/admin/departments"]');
  await page.waitForSelector('[data-create]');
  assert.strictEqual(await page.inputValue('[data-rename="1"] input[name=name]'), '北區業務部');
  assert.match(await page.textContent('table'), /2 人[\s\S]*王經理/);
  await page.fill('[data-create] input[name=name]', '東區業務部');
  await page.click('[data-create] button');
  await page.waitForSelector('.alert-success');
  assert.deepStrictEqual(rpcCalls.filter((c) => c.fn === 'admin_save_department').at(-1).args, { p_id: null, p_name: '東區業務部' });
  await page.context().close();
});

test('手機版面不會水平捲動', async () => {
  const page = await login('boss', { width: 390, height: 800 });
  await page.waitForSelector('.stats');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.strictEqual(overflow, false);
  await shot(page, 'ui-review-mobile');
  await page.goto(base + '#/reports/1');
  await page.waitForSelector('.seal');
  assert.strictEqual(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
  await shot(page, 'd-report-mobile');
  await page.context().close();
});

test('週會紀錄：登打、調整順序、記錄人續編、發布與週次查詢', async () => {
  const boss = await login('boss');
  const amy = await login('amy');
  try {
    await boss.getByRole('link', { name: '週會紀錄', exact: true }).click();
    await boss.getByRole('button', { name: '新增紀錄' }).click();
    await boss.getByLabel('會議日期').fill(LAST_WEEK);
    await boss.getByLabel('記錄人').selectOption(U.amy);
    // 預設列出部門所有人員；已在名單上的人員不能從下拉選單重複加入
    const entries = boss.locator('details.meeting-attendee');
    assert.deepEqual(await entries.locator('summary').allTextContents(), ['王經理', '陳小明']);
    const enabledOptions = () => boss.$$eval('[data-roster] option', (o) => o.filter((x) => x.value && !x.disabled).map((x) => x.textContent));
    assert.deepEqual(await enabledOptions(), []);
    await shot(boss, 'f-meeting-new');
    // 王經理未出席 → 移除後可再從下拉選單加入
    await entries.first().locator('summary').click();
    await entries.first().getByRole('button', { name: '移除' }).click();
    assert.deepEqual(await entries.locator('summary').allTextContents(), ['陳小明']);
    assert.deepEqual(await enabledOptions(), ['王經理']);
    await entries.first().locator('summary').click();
    await entries.first().getByLabel('報告內容').fill('第一段週會報告');
    await boss.getByRole('button', { name: '加入臨時出席者' }).click();
    await entries.last().getByLabel('姓名').fill('來賓');
    await entries.last().getByLabel('個人附註').fill('來賓附註');
    await entries.last().getByRole('button', { name: '上移' }).click();
    await boss.getByLabel('全場附註').fill('共同公告');
    await boss.getByRole('button', { name: '儲存草稿' }).click();
    await boss.getByText('已儲存週會草稿。').waitFor();
    const meetingUrl = boss.url();

    await amy.goto(meetingUrl);
    await amy.getByRole('heading', { name: '編輯週會紀錄' }).waitFor();
    assert.equal(await amy.getByRole('button', { name: '發布紀錄' }).count(), 0);
    await amy.locator('summary').filter({ hasText: '陳小明' }).click();
    await amy.locator('details[open]').getByLabel('報告內容').fill('記錄人補登');
    await amy.getByRole('button', { name: '儲存草稿' }).click();
    await amy.getByText('已儲存週會草稿。').waitFor();

    await boss.reload();
    await boss.getByRole('button', { name: '發布紀錄' }).click();
    await boss.getByText('已發布週會紀錄。').waitFor();
    await amy.getByRole('link', { name: '返回週會紀錄' }).click();
    await amy.getByLabel('週次（選該週任一天）').fill(THIS_WEEK);
    await amy.getByRole('button', { name: '查詢', exact: true }).click();
    await amy.getByText('目前沒有符合條件的週會紀錄。').waitFor();
    await amy.getByLabel('週次（選該週任一天）').fill(addDaysStr(LAST_WEEK, 3));
    await amy.getByRole('button', { name: '查詢', exact: true }).click();
    await amy.getByRole('link', { name: LAST_WEEK }).click();
    await amy.getByText('共同公告').waitFor();
    assert.deepEqual(await amy.locator('summary').allTextContents(), ['來賓', '陳小明']);
    await amy.locator('summary').filter({ hasText: '陳小明' }).click();
    await amy.locator('details.meeting-attendee').getByText('記錄人補登').waitFor();
    // 列印：有列印按鈕；列印版面展開所有人的報告，隱藏可折疊的清單
    assert.equal(await amy.getByRole('button', { name: /列印／輸出 PDF/ }).count(), 1);
    await amy.emulateMedia({ media: 'print' });
    assert.deepEqual(await amy.locator('.meeting-print-item h3').allTextContents(), ['1. 來賓', '2. 陳小明']);
    assert.equal(await amy.locator('.meeting-print-item').first().isVisible(), true);
    assert.equal(await amy.locator('details.meeting-attendee').first().isVisible(), false);
    assert.match(await amy.locator('.meeting-print-item').last().textContent(), /記錄人補登/);
    assert.match(await amy.locator('.meeting-print-item').first().textContent(), /個人附註：來賓附註/);
    await shot(amy, 'g-meeting-print');
    await amy.emulateMedia({ media: 'screen' });
    assert.equal(await amy.locator('.meeting-print-item').first().isVisible(), false);
  } finally {
    await boss.context().close();
    await amy.context().close();
  }
});

test('週會紀錄：一般人員也能新增紀錄（自己擔任記錄人），由主管發布', async () => {
  const amy = await login('amy');
  const boss = await login('boss');
  try {
    await amy.getByRole('link', { name: '週會紀錄', exact: true }).click();
    await amy.getByRole('button', { name: '新增紀錄' }).click();
    await amy.getByRole('heading', { name: '新增週會紀錄' }).waitFor();
    assert.equal(await amy.getByLabel('記錄人').count(), 0, '一般人員不能指定記錄人');
    assert.equal(await amy.getByRole('button', { name: '發布紀錄' }).count(), 0);
    assert.match(await amy.textContent('form'), /請部門主管確認並發布/);
    const entries = amy.locator('details.meeting-attendee');
    assert.deepEqual(await entries.locator('summary').allTextContents(), ['王經理', '陳小明'], '一般人員也有預設名單');
    await amy.getByLabel('會議日期').fill(THIS_WEEK);
    await entries.last().locator('summary').click();
    await entries.last().getByLabel('報告內容').fill('專員自行建立');
    await amy.getByRole('button', { name: '儲存草稿' }).click();
    await amy.getByText('已儲存週會草稿。').waitFor();
    const saved = rpcCalls.filter((c) => c.fn === 'save_meeting_minutes').at(-1);
    assert.equal(saved.uid, U.amy);
    assert.equal(saved.args.p_recorder_id, U.amy);
    assert.equal(saved.args.p_publish, false);

    assert.equal(await amy.getByRole('button', { name: '刪除紀錄' }).count(), 0);
    await boss.goto(amy.url());
    await boss.getByRole('button', { name: '發布紀錄' }).click();
    await boss.getByText('已發布週會紀錄。').waitFor();

    // 具主管權限的主管：刪除已發布的紀錄（一般人員沒有刪除按鈕）
    const meetingId = Number(boss.url().match(/meetings\/(\d+)/)[1]);
    await amy.reload(); // 同一網址，重新載入以顯示已發布的版本
    await amy.getByRole('button', { name: /列印／輸出 PDF/ }).waitFor();
    assert.equal(await amy.getByRole('button', { name: '刪除紀錄' }).count(), 0);
    await boss.getByRole('button', { name: '刪除紀錄' }).click(); // 登入時已設定自動確認
    await boss.getByText('已刪除週會紀錄。').waitFor();
    assert.deepEqual(rpcCalls.filter((c) => c.fn === 'admin_delete_meeting').at(-1).args, { p_id: meetingId });
    assert.equal(db.meeting_minutes.some((m) => m.id === meetingId), false);
    assert.equal(await boss.locator(`a[href="#/meetings/${meetingId}"]`).count(), 0);

    // 系統管理員：刪除草稿
    const adm = await login('admin');
    await adm.waitForSelector('.stats');
    const draftId = db.meeting_minutes.length + 1;
    db.meeting_minutes.push({ id: draftId, department_id: 1, meeting_date: THIS_WEEK, recorder_id: U.amy, recorder_name: '陳小明', attendees: [], notes: '', published_at: null, revision: 1 });
    await adm.goto(base + `#/meetings/${draftId}`);
    await adm.getByRole('button', { name: '刪除紀錄' }).click();
    await adm.getByText('已刪除週會紀錄。').waitFor();
    assert.equal(db.meeting_minutes.some((m) => m.id === draftId), false);
    await adm.context().close();
  } finally {
    await amy.context().close();
    await boss.context().close();
  }
});

test('多層級核閱：經理不必等副理，各自隨時核閱；作者在核閱後不能編輯', async () => {
  // 北區加一位副理；陳小明新的一週週報
  const deputy = '00000000-0000-4000-8000-0000000000de';
  db.profiles.push({ id: deputy, username: 'deputy', name: '李副理', role: 'user', rank_id: 3, department_id: 1, active: true, must_change_password: false, created_at: '2026-01-01T00:00:00Z' });
  const WEEK2 = addDaysStr(LAST_WEEK, -7);
  const rid = Math.max(...db.reports.map((x) => x.id)) + 1;
  db.reports.push({ id: rid, user_id: U.amy, week_start: WEEK2, work_summary: '', daily_work: ['拜訪客戶', '', '', '', '', '', ''], daily_entries: [],
    customer_visits: '', sales_progress: '', next_week_plan: '', issues: '', status: 'submitted', submitted_at: new Date().toISOString(),
    updated_at: new Date().toISOString(), reviewed_at: null, reviewed_by: null, reviewer_name: '', review_comment: '' });
  const levelsText = (page) => page.$$eval('.signoff-levels li', (li) => li.map((x) => x.textContent.replace(/\s+/g, '')));

  // 經理：不必等副理，直接核閱
  const boss = await login('boss');
  await boss.waitForSelector('.stats');
  await boss.goto(base + `#/reports/${rid}`);
  await boss.waitForSelector('[data-review]');
  assert.deepStrictEqual(await levelsText(boss), ['副理待核閱', '經理待核閱']);
  assert.match(await boss.textContent('.review-box'), /尚待核閱：副理、經理/);
  await boss.fill('textarea[name=comment]', '請補充報價');
  await boss.click('button[value=review]');
  await boss.waitForSelector('.alert-success');
  const after = await levelsText(boss);
  assert.strictEqual(after[0], '副理待核閱');
  assert.match(after[1], /^經理.*王經理$/);
  assert.ok(await boss.$('button[value=unreview]'), '經理可撤回自己的核閱');
  assert.match(await boss.textContent('.stamp-comments'), /經理 王經理：請補充報價/);
  assert.match(await boss.textContent('.review-box'), /尚待核閱：副理/);

  // 作者：核閱中，不能再編輯
  const amy = await login('amy');
  await amy.waitForSelector('.highlight');
  await amy.goto(base + `#/reports/${rid}`);
  await amy.waitForSelector('.signoff');
  assert.match(await amy.textContent('h1'), /核閱中/);
  assert.strictEqual(await amy.$('a[href$="/edit"]'), null);
  await amy.goto(base + '#/reports');
  await amy.waitForSelector('table');
  assert.match(await amy.textContent('table'), /核閱中\s*1\/2[\s\S]*待 副理/);

  // 副理之後才核閱 → 全部完成
  const dep = await login('deputy');
  await dep.waitForSelector('.stats');
  await dep.goto(base + '#/review?week=all&status=mine');
  await dep.waitForSelector(`a.btn-sm[href^="#/reports/${rid}"]`);
  await dep.click(`a.btn-sm[href^="#/reports/${rid}"]`);
  await dep.waitForSelector('[data-review] button.btn-primary');
  await dep.click('[data-review] button.btn-primary');
  await dep.waitForSelector('.review-box.is-reviewed');
  const done = await levelsText(dep);
  assert.strictEqual(done.length, 2);
  assert.match(done[0], /^副理.*李副理$/);
  assert.match(done[1], /^經理.*王經理$/);
  await shot(dep, 'd-signoff');

  // 經理：完成後仍可撤回自己的章（副理的章保留）
  await boss.goto(base + `#/reports/${rid}?back=/review`);
  await boss.waitForSelector('.review-box.is-reviewed');
  await boss.click('button[value=unreview]'); // 登入時已設定自動確認
  await boss.waitForSelector('.alert-success');
  const withdrawn = await levelsText(boss);
  assert.match(withdrawn[0], /^副理.*李副理$/);
  assert.strictEqual(withdrawn[1], '經理待核閱');

  // 系統管理員：撤回全部核閱
  const adm = await login('admin');
  await adm.waitForSelector('.stats');
  await adm.goto(base + `#/reports/${rid}`);
  await adm.waitForSelector('[data-review]');
  await adm.click('button[value=unreview]');
  await adm.waitForSelector('.alert-success');
  assert.deepStrictEqual(await levelsText(adm), ['副理待核閱', '經理待核閱']);
  for (const p of [boss, dep, amy, adm]) await p.context().close();
});

test('指定核閱層級：系統管理員設定專員只由經理核閱', async () => {
  const rid = db.reports.find((r) => r.user_id === U.amy && r.week_start === addDaysStr(LAST_WEEK, -7)).id;
  const adm = await login('admin');
  await adm.waitForSelector('.stats');
  await adm.goto(base + `#/admin/users/${U.amy}`);
  await adm.waitForSelector('input[name=level_mode]');
  assert.strictEqual(await adm.isChecked('input[name=level_mode][value=default]'), true);
  assert.strictEqual(await adm.isVisible('input[name=levels][value="2"]'), false, '預設時不顯示職級');
  await adm.check('input[name=level_mode][value=custom]');
  assert.deepStrictEqual(await adm.$$eval('[data-levels] label', (l) => l.map((x) => x.textContent.trim())), ['副主任', '主任', '副理', '經理', '協理'], '只列出比專員高的職級');
  await adm.click('form[data-form] button.btn-primary');
  assert.match(await adm.textContent('[data-error]'), /請至少勾選一個核閱層級/);
  await adm.check('input[name=levels][value="2"]');
  await shot(adm, 'e-review-levels');
  await adm.click('form[data-form] button.btn-primary');
  await adm.waitForSelector('.alert-success');
  assert.deepStrictEqual(rpcCalls.filter((c) => c.fn === 'admin_set_review_levels').at(-1).args, { p_user_id: U.amy, p_rank_ids: [2] });
  assert.match(await adm.textContent('table'), /陳小明[\s\S]*?經理[\s\S]*?啟用/);

  // 週報只剩經理一層；經理現在就可以核閱
  await adm.goto(base + `#/reports/${rid}`);
  await adm.waitForSelector('.signoff');
  assert.deepStrictEqual(await adm.$$eval('.signoff-levels li', (li) => li.map((x) => x.textContent.replace(/\s+/g, ''))), ['經理待核閱']);
  const boss = await login('boss');
  await boss.waitForSelector('.stats');
  await boss.goto(base + `#/reports/${rid}`);
  await boss.waitForSelector('[data-review] button[value=review]');

  // 改回預設
  await adm.goto(base + `#/admin/users/${U.amy}`);
  await adm.waitForSelector('input[name=level_mode]');
  assert.strictEqual(await adm.isChecked('input[name=levels][value="2"]'), true);
  await adm.check('input[name=level_mode][value=default]');
  await adm.click('form[data-form] button.btn-primary');
  await adm.waitForSelector('.alert-success');
  assert.deepStrictEqual(rpcCalls.filter((c) => c.fn === 'admin_set_review_levels').at(-1).args, { p_user_id: U.amy, p_rank_ids: [] });
  for (const p of [adm, boss]) await p.context().close();
});

test('系統管理員可刪除週報；主管與作者沒有刪除按鈕', async () => {
  const WEEKX = addDaysStr(LAST_WEEK, -21);
  const rid = Math.max(...db.reports.map((x) => x.id)) + 1;
  db.reports.push({ id: rid, user_id: U.amy, week_start: WEEKX, work_summary: '', daily_work: ['要刪除的週報', '', '', '', '', '', ''], daily_entries: [],
    customer_visits: '', sales_progress: '', next_week_plan: '', issues: '', status: 'submitted', submitted_at: new Date().toISOString(),
    updated_at: new Date().toISOString(), reviewed_at: null, reviewed_by: null, reviewer_name: '', review_comment: '' });
  const boss = await login('boss');
  const amy = await login('amy');
  const adm = await login('admin');
  try {
    for (const p of [boss, amy]) {
      await p.goto(base + `#/reports/${rid}`);
      await p.getByText('要刪除的週報').waitFor();
      assert.equal(await p.getByRole('button', { name: '刪除週報' }).count(), 0);
    }
    await adm.waitForSelector('.stats');
    await adm.goto(base + `#/reports/${rid}?back=${encodeURIComponent('/review?week=all')}`);
    await adm.getByText('要刪除的週報').waitFor();
    await adm.getByRole('button', { name: '刪除週報' }).click(); // 登入時已設定自動確認
    await adm.getByText(/已刪除陳小明的週報/).waitFor();
    assert.deepEqual(rpcCalls.filter((c) => c.fn === 'admin_delete_report').at(-1).args, { p_id: rid });
    assert.equal(db.reports.some((r) => r.id === rid), false);
    assert.match(adm.url(), /#\/review/);
  } finally {
    for (const p of [boss, amy, adm]) await p.context().close();
  }
});

test('全程沒有 JavaScript 錯誤', () => {
  assert.deepStrictEqual(errors, []);
});
