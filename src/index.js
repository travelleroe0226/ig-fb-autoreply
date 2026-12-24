import ADMIN_HTML from "./admin.html";
export { Store } from "./store.js";

const DEFAULT_API_VER = "v24.0";
const COOKIE = "iga_s";

// ---------------------------------------------------------------- helpers
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

const store = (env) => env.STORE.get(env.STORE.idFromName("main"));

const enc = new TextEncoder();
async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, typeof data === "string" ? enc.encode(data) : data);
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const randomToken = (n = 24) =>
  [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

// Loose text matching: ignore case, full/half width, spaces, punctuation and emoji.
export const norm = (s) =>
  String(s || "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}\p{Extended_Pictographic}‍️]/gu, "");

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

// ---------------------------------------------------------------- Graph API
// Two token families:
//  - Instagram Login user token (IGAA…)   → graph.instagram.com, /me works, refresh weekly
//  - Unified Login system-user token (EAA…) → graph.facebook.com, address by IG account ID, never expires
export const isUnified = (s) => s.mode === "unified" || (!s.mode && /^EAA/.test(s.token || ""));

export const isRateLimit = (e) => [4, 17, 32, 613, 80002].includes(e?.code) || /request limit|rate limit/i.test(e?.message || "");

function graph(env, s, learn = () => {}) {
  const unified = isUnified(s);
  const base = (env.GRAPH_BASE || (unified ? "https://graph.facebook.com" : "https://graph.instagram.com")).replace(/\/$/, "");
  const ver = s.apiVersion || DEFAULT_API_VER;
  const ig = unified ? s.igUserId : "me";
  async function call(method, path, body, { versioned = true } = {}) {
    const url = `${base}${versioned ? "/" + ver : ""}${path}`;
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${s.token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data;
    try { data = await res.json(); } catch { data = {}; }
    if (!res.ok || data.error) {
      const e = new Error(data?.error?.message || `HTTP ${res.status}`);
      e.code = data?.error?.code;
      e.sub = data?.error?.error_subcode;
      // 診斷：記下 Meta 回傳的額度用量標頭，分辨是「應用程式層級」還是「帳號層級」限流
      if ([4, 17, 32, 613, 80002].includes(e.code)) e.usage = {
        app: res.headers.get("x-app-usage"), buc: res.headers.get("x-business-use-case-usage"),
        acct: res.headers.get("x-ad-account-usage"), path: path.split("?")[0].replace(/\d{6,}/g, "#"),
      };
      throw e;
    }
    return data;
  }
  return {
    unified,
    settings: s,
    learn,
    me: async () => {
      if (!unified) return call("GET", "/me?fields=user_id,username,name,profile_picture_url");
      if (!s.igUserId) throw new Error("需要 IG 帳號編號");
      const r = await call("GET", `/${s.igUserId}?fields=id,username,name,profile_picture_url`);
      return { ...r, user_id: r.id };
    },
    // Unified tokens: try to discover the IG account(s) the system user can reach.
    discover: async () => {
      const found = [];
      try {
        const r = await call("GET", "/me/accounts?fields=instagram_business_account{id,username}&limit=50");
        for (const p of r.data || []) if (p.instagram_business_account) found.push(p.instagram_business_account);
      } catch {}
      return found;
    },
    media: () => call("GET", `/${ig}/media?fields=id,caption,media_type,media_product_type,thumbnail_url,media_url,permalink,timestamp&limit=36`),
    deleteComment: (commentId) => call("DELETE", `/${commentId}`),
    raw: (method, path, body) => call(method, path, body),
    hideComment: (commentId) => call("POST", `/${commentId}`, { hide: true }),
    replyComment: (commentId, message) => call("POST", `/${commentId}/replies`, { message }),
    comments: async (mediaId, max = 2000, fields = "id,text,username,timestamp") => {
      const out = []; let after = "";
      while (out.length < max) {
        const r = await call("GET", `/${mediaId}/comments?fields=${fields}&limit=100${after ? "&after=" + encodeURIComponent(after) : ""}`);
        out.push(...(r.data || []));
        after = r.paging?.next ? r.paging.cursors?.after : "";
        if (!after) break;
      }
      return out;
    },
    send: async (recipient, message) => {
      if (unified && s.msgPath === "me") return call("POST", "/me/messages", { recipient, message });
      try { return await call("POST", `/${ig}/messages`, { recipient, message }); }
      catch (e) {
        if (!unified || e.code === 10 || e.code === 551 || isRateLimit(e)) throw e; // permission / user-unavailable: don't retry
        let r;
        try { r = await call("POST", "/me/messages", { recipient, message }); }
        catch { throw e; } // 備用路徑也失敗：回報原本的錯誤，不要被「Object 'me'」蓋掉
        s.msgPath = "me"; learn({ msgPath: "me" });
        return r;
      }
    },
    userProfile: (igsid) => call("GET", `/${igsid}?fields=username,is_user_follow_business`),
    subscribe: () => call("POST", `/${ig}/subscribed_apps?subscribed_fields=comments,messages,messaging_postbacks`),
    refresh: () =>
      call("GET", `/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(s.token)}`, null, { versioned: false }),
  };
}

// Facebook Page client: page access token on graph.facebook.com, Messenger for DMs.
function fbGraph(env, s) {
  const base = (env.GRAPH_BASE || "https://graph.facebook.com").replace(/\/$/, "");
  const ver = s.apiVersion || DEFAULT_API_VER;
  const page = s.fbPageId;
  async function call(method, path, body) {
    const res = await fetch(`${base}/${ver}${path}`, {
      method,
      headers: { authorization: `Bearer ${s.fbPageToken}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data;
    try { data = await res.json(); } catch { data = {}; }
    if (!res.ok || data.error) {
      const e = new Error(data?.error?.message || `HTTP ${res.status}`);
      e.code = data?.error?.code;
      throw e;
    }
    return data;
  }
  return {
    platform: "fb",
    settings: { ...s, noButtonTpl: s.fbNoButtonTpl },
    learn: () => {},
    media: async () => {
      const [posts, reels] = await Promise.all([
        call("GET", `/${page}/posts?fields=id,message,full_picture,permalink_url,created_time&limit=30`).catch(() => ({ data: [] })),
        call("GET", `/${page}/video_reels?fields=id,description,picture,permalink_url,created_time&limit=20`).catch(() => ({ data: [] })),
      ]);
      const out = (posts.data || []).map((p) => ({ id: p.id, caption: p.message || "", thumbnail_url: p.full_picture || "", permalink: p.permalink_url, timestamp: p.created_time }));
      const known = new Set(out.map((m) => fbVideoId(m.permalink)).filter(Boolean));
      for (const r of reels.data || []) if (!known.has(r.id))
        out.push({ id: r.id, caption: r.description || "", thumbnail_url: r.picture || "", permalink: r.permalink_url, timestamp: r.created_time });
      return { data: out.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp))) };
    },
    replyComment: (commentId, message) => call("POST", `/${commentId}/comments`, { message }),
    send: (recipient, message) => call("POST", `/${page}/messages`, { recipient, message, messaging_type: "RESPONSE" }),
    subscribe: () => call("POST", `/${page}/subscribed_apps?subscribed_fields=feed,messages,messaging_postbacks`),
  };
}
const fbVideoId = (url) => (String(url || "").match(/\/(?:reel|videos)\/(\d+)/) || [])[1] || null;

// Message with buttons. Tries the button template first (long text allowed),
// falls back to a generic template (80-char title) if Instagram rejects it.
async function sendButtons(g, recipient, text, buttons) {
  const btns = buttons.slice(0, 3);
  if (g.settings.noButtonTpl !== "1") try {
    return await g.send(recipient, {
      attachment: { type: "template", payload: { template_type: "button", text: text.slice(0, 640), buttons: btns } },
    });
  } catch (e) {
    if (isRateLimit(e)) throw e; // 限流：什麼都還沒送出，讓上層排隊重試，不要退回只送文字
    if (e.code === 100) g.settings.noButtonTpl = "1"; // 這次改用備用格式；不永久記住，避免一次意外錯誤讓之後全部變成「👇」卡片
  }
  {
    const isPrivateReply = !!recipient.comment_id;
    if (!isPrivateReply) {
      await g.send(recipient, { text: text.slice(0, 1000) });
      return g.send(recipient, {
        attachment: { type: "template", payload: { template_type: "generic", elements: [{ title: (btns[0]?.title || "連結").slice(0, 80), buttons: btns }] } },
      });
    }
    return g.send(recipient, {
      attachment: {
        type: "template",
        payload: { template_type: "generic", elements: [{ title: text.slice(0, 80), subtitle: text.slice(80, 160) || undefined, buttons: btns }] },
      },
    });
  }
}

const pj = (v, d) => { if (v && typeof v === "object") return v; try { const x = JSON.parse(v); return x && typeof x === "object" ? x : d; } catch { return d; } };
// ---------------------------------------------------------------- flow
function ruleMatches(rule, mediaIds, text, platform = "ig") {
  if (!rule.enabled) return false;
  if ((rule.platform || "ig") !== platform) return false;
  const m = rule.media || {};
  const ids = [].concat(mediaIds).filter(Boolean);
  if (m.mode === "specific" && !(m.ids || []).some((id) => ids.includes(id))) return false;
  const k = rule.match || {};
  if (k.mode === "any") return true;
  // Light match keeps symbols (so "+1" stays "+1"); loose match also ignores punctuation/emoji,
  // but only when the keyword still has real content after stripping.
  const light = (x) => String(x || "").normalize("NFKC").toLowerCase().replace(/[\s\p{Extended_Pictographic}\u200d\ufe0f]/gu, "");
  const tl = light(text), tn = norm(text);
  return (k.keywords || []).some((kw) => {
    const kl = light(kw), kn = norm(kw);
    if (!kl) return false;
    if (tl.includes(kl)) return true;
    return kn.length >= 2 && kn === kl.replace(/[\p{P}\p{S}]/gu, "") && /[\p{L}]/u.test(kn) && tn.includes(kn);
  });
}
// More specific rules win: specific media > any media, keywords > any word.
const ruleRank = (r) => (r.media?.mode === "specific" ? 0 : 2) + (r.match?.mode === "any" ? 1 : 0);

function linkButtons(rule, origin, igUser, only) {
  return (rule.link?.buttons || [])
    .map((b, i) => ({ b, i }))
    .filter(({ b, i }) => b.title && b.url && (!only || only.includes(i)))
    .slice(0, 3)
    .map(({ b, i }) => ({ type: "web_url", title: b.title.slice(0, 20), url: `${origin}/r/${rule.id}/${i}/${encodeURIComponent(igUser)}` }));
}

// A campaign with an end date: after it, every step sends the "活動已結束" message instead.
const isExpired = (rule, now = Date.now()) => !!(rule.expiry?.enabled && rule.expiry.until && now > Date.parse(rule.expiry.until + "T23:59:59+08:00"));

const DEFAULT_RETRY = "咦～好像還沒確認到你的追蹤耶 👀\n\n如果剛剛已經追蹤了，可以再點一次下方按鈕試試唷";
async function sendStep(st, g, rule, step, recipient, igUser, username, origin, opts = {}) {
  const gotoBtn = (title) => ({ type: "postback", title: (title || "好").slice(0, 20),
    payload: `${step === "follow" ? "GF" : "GO"}|${rule.id}` });
  if (isExpired(rule)) {
    const btns = linkButtons(rule, origin, igUser, rule.expiry.keep || []);
    const text = (rule.expiry.text || "這次的活動已經結束囉，謝謝你的支持 ❤️").slice(0, 640);
    if (btns.length) await sendButtons(g, recipient, text, btns);
    else await g.send(recipient, { text });
    await st.log({ rule_id: rule.id, type: "ended_sent", ig_user: igUser, username });
    return;
  }
  if (step === "opening") {
    await sendButtons(g, recipient, rule.opening.text, [gotoBtn(rule.opening.button)]);
    await st.log({ rule_id: rule.id, type: "opening_dm", ig_user: igUser, username });
  } else if (step === "follow") {
    const fg = rule.followGate;
    const text = (opts.retry ? (fg.retryText?.trim() || DEFAULT_RETRY) : fg.text);
    const st0 = g.settings || {};
    const profileUrl = g.platform === "fb" ? (st0.fbPageId && `https://www.facebook.com/${st0.fbPageId}`) : (st0.igUsername && `https://www.instagram.com/${st0.igUsername}/`);
    const btns = [];
    if (fg.profile?.enabled !== false && profileUrl) btns.push({ type: "web_url", title: (fg.profile?.title?.trim() || "前往我的主頁").slice(0, 20), url: profileUrl });
    btns.push(gotoBtn(fg.button || "我追蹤好了"));
    await sendButtons(g, recipient, text, btns);
    await st.log({ rule_id: rule.id, type: "follow_ask", ig_user: igUser, username, detail: opts.retry ? "還沒追蹤，再提醒" : undefined });
  } else {
    if (opts.thanks && rule.followGate?.thanksText?.trim()) await g.send(recipient, { text: rule.followGate.thanksText.slice(0, 1000) });
    const btns = linkButtons(rule, origin, igUser);
    if (btns.length) await sendButtons(g, recipient, rule.link.text, btns);
    else await g.send(recipient, { text: rule.link.text.slice(0, 1000) });
    await st.log({ rule_id: rule.id, type: "link_sent", ig_user: igUser, username });
  }
}

async function isFollowing(g, igUser) {
  const p = await g.userProfile(igUser);
  return p.is_user_follow_business === true;
}

const delayNote = (eventTime, receivedAt = Date.now()) => {
  if (!eventTime) return "";
  const ms = receivedAt - (eventTime < 1e12 ? eventTime * 1000 : eventTime);
  return ms >= 0 && ms < 864e5 ? `Meta 送達 ${(ms / 1000).toFixed(1)} 秒` : "";
};

// c = { platform, commentId, fromId, username, text, mediaIds }
async function handleComment(env, s, c, origin, eventTime, receivedAt) {
  const t0 = Date.now();
  const st = store(env);
  const { platform, commentId } = c;
  if (!commentId) return;
  const user = c.fromId || "c" + commentId; // Facebook may hide who commented; private reply only needs the comment
  if (!(await st.markSeen("c:" + commentId)) && !c.force) return;

  const rules = (await st.listRules()).sort((a, b) => ruleRank(a) - ruleRank(b));
  { // 廣告影片的留言：換回原貼文 id 再比對規則
    const ad = pj(s.adMedia, {}), ids = [].concat(c.mediaIds).filter(Boolean);
    for (const [orig, ads] of Object.entries(ad)) if ((ads || []).some((a) => ids.includes(a))) ids.push(orig);
    c = { ...c, mediaIds: ids };
  }
  const rule = rules.find((r) => ruleMatches(r, c.mediaIds, c.text, platform));
  if (!rule) return;
  // our own public replies come back as comments too; never answer them
  if ((rule.publicReply?.texts || []).some((t) => t.trim() && t.trim() === String(c.text || "").trim())) return;

  const g = platform === "fb" ? fbGraph(env, s) : graph(env, s);
  const note = delayNote(eventTime, receivedAt);
  await st.log({ rule_id: rule.id, type: "comment_match", ig_user: user, username: c.username, detail: (note ? note + "｜" : "") + (c.text || "") + "｜#" + commentId });
  await st.touchUser(user, c.username, rule.id);

  // 限流期間：新留言不插隊，排進補送隊伍（先留言的先補）
  if (platform === "ig" && !c.force) {
    const recent = await st.listEvents(150);
    if (recent.some((e) => e.rule_id === rule.id && e.type === "error" && /限流|request limit/.test(e.detail || "") && Date.now() - e.ts < 10 * 60e3)) {
      await st.log({ rule_id: rule.id, type: "queued", ig_user: user, username: c.username, detail: "限流中，已排隊等補送" });
      await st.addPending({ comment_id: commentId, rule_id: rule.id, ig_user: user, username: c.username, text: c.text, media_id: (c.mediaIds || [])[0], ts: eventTime ? (eventTime < 1e12 ? eventTime * 1000 : eventTime) : Date.now() });
      return "queued";
    }
  }

  // DM first; the public "已私訊" reply only goes out after the DM actually succeeded
  // (and never twice for the same person, so a later 補送 doesn't double-comment).
  const publicReply = async () => {
    const texts = (rule.publicReply?.texts || []).filter((t) => t.trim());
    if (rule.publicReply?.enabled && texts.length) {
      try {
        if (await st.hasEvent(rule.id, "public_reply", user)) return;
        const r = await g.replyComment(commentId, pick(texts));
        if (r?.id) await st.markSeen("c:" + r.id);
        await st.log({ rule_id: rule.id, type: "public_reply", ig_user: user, username: c.username });
      } catch (e) {
        await st.log({ rule_id: rule.id, type: "error", ig_user: user, username: c.username, detail: "公開回覆失敗：" + e.message });
      }
    }
  };

  // Private reply: one message per comment, so it must carry a button —
  // tapping it opens the 24h window for the rest of the flow.
  let failed = null;
  const step = rule.opening?.enabled ? "opening" : rule.followGate?.enabled ? "follow" : "link";
  try {
    if (step === "follow" && platform === "ig" && (await isFollowing(g, c.fromId).catch(() => false))) {
      await sendStep(st, g, rule, "link", { comment_id: commentId }, user, c.username, origin);
    } else {
      await sendStep(st, g, rule, step, { comment_id: commentId }, user, c.username, origin);
    }
  } catch (e) {
    await st.log({ rule_id: rule.id, type: "error", ig_user: user, username: c.username, detail: "私訊失敗：" + (isRateLimit(e) ? "Meta 限流，稍後自動補送｜" : "") + e.message + (e.usage ? "｜" + JSON.stringify(e.usage) : "") });
    failed = isRateLimit(e) ? "ratelimit" : "error";
  }
  if (!failed) { await publicReply(); await st.removePending(commentId); }
  else if (platform === "ig") await st.addPending({ comment_id: commentId, rule_id: rule.id, ig_user: user, username: c.username, text: c.text, media_id: (c.mediaIds || [])[0], ts: eventTime ? (eventTime < 1e12 ? eventTime * 1000 : eventTime) : Date.now() });
  await st.log({ rule_id: rule.id, type: "timing", ig_user: user, username: c.username, detail: `處理留言共 ${((Date.now() - t0) / 1000).toFixed(1)} 秒` });
  return failed;
}

// 私訊觸發的流程也從第一步開始：先送開場訊息＋按鈕，對方點了才查追蹤、給網址（跟留言流程一樣）
async function startFlowDm(env, s, rule, uid, username, origin) {
  const st = store(env), g = graph(env, s);
  const step = rule.opening?.enabled ? "opening" : rule.followGate?.enabled ? "follow" : "link";
  try { await sendStep(st, g, rule, step, { id: uid }, uid, username, origin); return null; }
  catch (e) { await st.log({ rule_id: rule.id, type: "error", ig_user: uid, username, detail: "私訊失敗：" + e.message }); return isRateLimit(e) ? "ratelimit" : "error"; }
}
async function handlePostback(env, s, ev, origin, receivedAt, platform = "ig") {
  const st = store(env);
  const uid = ev.sender?.id;
  const payload = ev.postback?.payload || "";
  if (!uid || !/^G[OF]\|/.test(payload)) return;
  const t0 = Date.now();
  const [fresh, rule, user] = await Promise.all([
    ev.postback?.mid ? st.markSeen("p:" + ev.postback.mid) : true,
    st.getRule(payload.slice(3)),
    st.getUser(uid),
  ]);
  if (!fresh || !rule) return;
  const username = user?.username || null;
  try {
    let next = "link";
    if (platform === "fb") {
      // Facebook can't tell us who follows the Page: show the reminder once, then trust the tap.
      if (payload.startsWith("GO|") && rule.followGate?.enabled) next = "follow";
      await sendStep(st, fbGraph(env, s), rule, next, { id: uid }, uid, username, origin, { thanks: payload.startsWith("GF|") });
    } else {
      const g = graph(env, s, (patch) => st.setSettings(patch));
      let following = true;
      if (rule.followGate?.enabled) {
        // someone confirmed as a follower in the last 30 min doesn't need another lookup
        if (user?.followed_at && Date.now() - user.followed_at < 30 * 60e3) following = true;
        else {
          try {
            following = await isFollowing(g, uid);
            // 剛按追蹤時 Meta 可能還沒更新：查到「沒追蹤」就等 4 秒再查一次
            if (!following) { await new Promise((r) => setTimeout(r, 4000)); following = await isFollowing(g, uid); }
          }
          catch (e) {
            if (isRateLimit(e)) {
              // 限流查不到追蹤：不放行，排隊等下一輪重查（每 2 分鐘自動重試）
              await st.log({ rule_id: rule.id, type: "error", ig_user: uid, username, detail: "私訊失敗：Meta 限流，查追蹤排隊中｜" + e.message + (e.usage ? "｜" + JSON.stringify(e.usage) : "") });
              return "ratelimit";
            }
            // 其他原因查不到：當作還沒追蹤，請他追蹤（不直接給連結）
            await st.log({ rule_id: rule.id, type: "error", ig_user: uid, username, detail: "查追蹤失敗，先請他追蹤：" + e.message });
            following = false;
          }
        }
        if (following) st.markFollowed(uid);
      }
      await sendStep(st, g, rule, following ? "link" : "follow", { id: uid }, uid, username, origin,
        { retry: !following && payload.startsWith("GF|"), thanks: following && payload.startsWith("GF|") });
    }
    const note = delayNote(ev.timestamp, receivedAt);
    await st.log({ rule_id: rule.id, type: "timing", ig_user: uid, username,
      detail: `按鈕：${note ? note + "，" : ""}處理 ${((Date.now() - t0) / 1000).toFixed(1)} 秒` });
  } catch (e) {
    await st.log({ rule_id: rule.id, type: "error", ig_user: uid, username, detail: "私訊失敗：" + (isRateLimit(e) ? "Meta 限流，稍後自動補送｜" : "") + e.message + (e.usage ? "｜" + JSON.stringify(e.usage) : "") });
    return isRateLimit(e) ? "ratelimit" : "error";
  }
}

// 按了按鈕卻沒收到下一則（當時失敗）的人：24 小時視窗內重送
async function retryStuck(env, s, origin, { dry = false, max = 15 } = {}) {
  const st = store(env);
  const evs = await st.listEvents(1000);
  const out = { sent: [], errors: [], stopped: false };
  const byUser = new Map();
  for (const e of evs) if (e.ig_user && e.rule_id) (byUser.get(e.rule_id + "|" + e.ig_user) || byUser.set(e.rule_id + "|" + e.ig_user, []).get(e.rule_id + "|" + e.ig_user)).push(e);
  const groups = [...byUser.values()].map((l) => l.sort((a, b) => a.ts - b.ts)).sort((a, b) => (a.find((e) => e.type === "comment_match" || e.type === "opening_dm")?.ts || a[0].ts) - (b.find((e) => e.type === "comment_match" || e.type === "opening_dm")?.ts || b[0].ts)); // 先來的先處理
  for (const l of groups) {
    const last = l[l.length - 1];
    const hadOpen = l.some((e) => e.type === "opening_dm" || e.type === "follow_ask" || e.type === "dm_request");
    if (!hadOpen || l.some((e) => e.type === "link_sent")) continue;
    if (last.type !== "error" || !/私訊失敗/.test(last.detail || "")) continue;
    if (Date.now() - last.ts > 23 * 3600e3) continue;
    const rule = await st.getRule(last.rule_id);
    if (!rule || !rule.enabled || (rule.platform || "ig") !== "ig") continue;
    const name = l.find((e) => e.username)?.username || last.ig_user;
    if (dry) { out.sent.push({ username: name }); continue; }
    if (out.stopped || out.sent.length >= max) { out.stopped = true; continue; }
    const r = await handlePostback(env, s, { sender: { id: last.ig_user }, postback: { payload: "GO|" + rule.id }, timestamp: Date.now() }, origin, Date.now(), "ig");
    if (r === "ratelimit") { out.stopped = true; out.errors.push({ username: name, error: "限流" }); }
    else if (r) { // 非限流的失敗（例如對方帳號不見）：不再重試，免得每輪卡住隊伍
      out.errors.push({ username: name, error: "失敗" });
      await st.log({ rule_id: rule.id, type: "retry_giveup", ig_user: last.ig_user, username: name, detail: "重送失敗，不再重試" });
    }
    else out.sent.push({ username: name });
  }
  return out;
}

async function processWebhook(env, body, origin, receivedAt = Date.now()) {
  const st = store(env);
  const s = await st.getSettings();
  if (body.object === "page") {
    await st.setSettings({ lastFbHook: JSON.stringify(body).slice(0, 3000), lastFbHookAt: Date.now() });
    if (!s.fbPageToken) return;
    for (const entry of body.entry || []) {
      if (s.fbPageId && entry.id !== s.fbPageId) continue;
      for (const ch of entry.changes || []) {
        const v = ch.value || {};
        if (ch.field !== "feed" || v.item !== "comment" || v.verb !== "add") continue;
        if (v.from?.id && v.from.id === s.fbPageId) continue; // the Page itself
        const postId = v.post_id || v.post?.id || "";
        const mediaIds = [postId, postId.split("_")[1], fbVideoId(v.post?.permalink_url)];
        await handleComment(env, s, { platform: "fb", commentId: v.comment_id, fromId: v.from?.id, username: v.from?.name || null,
          text: v.message, mediaIds }, origin, v.created_time || entry.time, receivedAt);
      }
      for (const ev of entry.messaging || []) {
        if (ev.message?.is_echo) continue;
        if (ev.postback) await handlePostback(env, s, ev, origin, receivedAt, "fb");
      }
    }
    return;
  }
  if (!s.token) return;
  for (const entry of body.entry || []) {
    if (!s.igUserId && entry.id) { s.igUserId = entry.id; await st.setSettings({ igUserId: entry.id }); }
    for (const ch of entry.changes || []) {
      if (ch.field !== "comments" && ch.field !== "live_comments") continue;
      const v = ch.value || {};
      try { const lc = pj((await st.getSettings()).lastCommentMedia, []).slice(-7); lc.push({ t: Date.now(), own: v.from?.id === s.igUserId || v.from?.username === s.igUsername, media: v.media || null, parent: !!v.parent_id }); await st.setSettings({ lastCommentMedia: JSON.stringify(lc) }); } catch {}
      const om = v.media?.original_media_id, am = v.media?.id;
      if (am && !om && v.media?.media_product_type === "AD" && !Object.values(pj(s.adMedia, {})).flat().includes(am)) {
        try { const un = pj((await st.getSettings()).unmappedAds, {}); if (!un[am]) { un[am] = Date.now(); await st.setSettings({ unmappedAds: JSON.stringify(un) }); await st.log({ type: "error", detail: "新的廣告留言來源還沒對應到貼文：" + am }); } } catch {}
      }
      if (om && am && om !== am) { // 自己在廣告留言底下回覆也算：記下「推廣用的廣告影片 id → 原貼文」，補送時也去抓廣告那邊的留言
        const map = pj((await st.getSettings()).adMedia, {});
        if (!(map[om] || []).includes(am)) {
          map[om] = [...(map[om] || []), am].slice(-10); await st.setSettings({ adMedia: JSON.stringify(map) }); s.adMedia = map;
          // 第一次認出這支廣告：馬上把廣告那邊漏掉的人依留言先後排進隊伍（每 2 分鐘補一批），不等 30 分鐘
          for (const r of await st.listRules()) if (r.enabled && (r.platform || "ig") === "ig" && (r.media?.ids || []).includes(om))
            try { await backfillRule(env, s, r, origin, { dry: true, seed: true }); await st.log({ type: "backfill", rule_id: r.id, detail: "認出推廣廣告，漏掉的留言已排進隊伍" }); } catch {}
        }
      }
      const own = v.from?.id === s.igUserId || (s.igUsername && v.from?.username === s.igUsername);
      if (own && v.parent_id) { // 你自己回覆某則留言：順便確認那則留言的人有沒有拿到私訊（廣告那邊的留言常常沒有通知進來）
        try {
          const pc = await graph(env, s).raw("GET", `/${v.parent_id}?fields=id,text,username,from,media{id}`);
          const pm = pc.media?.id, om2 = v.media?.original_media_id || v.media?.id;
          if (pm && om2 && pm !== om2) {
            const map = pj((await st.getSettings()).adMedia, {});
            if (!(map[om2] || []).includes(pm)) { map[om2] = [...(map[om2] || []), pm].slice(-10); await st.setSettings({ adMedia: JSON.stringify(map) }); s.adMedia = map; }
          }
          if (pc.from?.id && pc.from.id !== s.igUserId)
            await handleComment(env, s, { platform: "ig", commentId: pc.id, fromId: pc.from.id, username: pc.username || pc.from.username, text: pc.text, mediaIds: [pm, om2, v.media?.id], ownerReplied: true }, origin, null, Date.now());
        } catch (e) { await st.log({ type: "error", detail: "查回覆的上一層留言失敗：" + e.message }); }
      }
      if (v.from?.id === s.igUserId || (s.igUsername && v.from?.username === s.igUsername)) continue; // our own replies
      if (!v.from?.id) continue;
      if (await linkLeak(st, v.text)) {
        try { await graph(env, s).hideComment(v.id); await st.log({ type: "hidden", ig_user: v.from.id, username: v.from.username, detail: "留言貼了連結，已自動隱藏：" + String(v.text).slice(0, 60) }); }
        catch (e) { await st.log({ type: "error", ig_user: v.from.id, username: v.from.username, detail: "隱藏留言失敗：" + e.message }); }
        continue;
      }
      await handleComment(env, s, { platform: "ig", commentId: v.id, fromId: v.from.id, username: v.from.username,
        text: v.text, mediaIds: [am, om], isReply: !!v.parent_id }, origin, entry.time, receivedAt); // 推廣中的貼文：留言掛在廣告的 media id 上，原貼文在 original_media_id
    }
    for (const ev of entry.messaging || []) {
      if (ev.message?.is_echo) continue;
      if (ev.message && !ev.postback) { // 只記「收到什麼類型」，用來確認限動提及、轉發有沒有送進來（不存內容）
        try {
          const cur = JSON.parse((await store(env).getSettings()).igMsgLog || "[]");
          cur.unshift({ at: Date.now(), from: ev.sender?.id, text: !!ev.message.text, kinds: (ev.message.attachments || []).map((a) => a.type), unsupported: !!ev.message.is_unsupported });
          await store(env).setSettings({ igMsgLog: JSON.stringify(cur.slice(0, 20)) });
        } catch {}
      }
      if (ev.postback) await handlePostback(env, s, ev, origin, receivedAt, "ig");
      else if (ev.message?.text && ev.sender?.id && ev.sender.id !== s.igUserId) {
        await handleDmKeyword(env, s, ev.sender.id, ev.message.text, ev.message.mid, origin, receivedAt);
      }
    }
  }
}

// 規則裡要靠追蹤才拿得到的網址：有人直接貼在留言區，就自動隱藏（不刪除，對方自己還看得到）
async function linkLeak(st, text) {
  const hosts = new Set();
  for (const r of await st.listRules()) for (const b of r.link?.buttons || []) { try { hosts.add(new URL(b.url).host.replace(/^www\./, "")); } catch {} }
  const t = String(text || "").toLowerCase();
  return [...hosts].some((h) => h && t.includes(h.toLowerCase()));
}

// 觀看數／留言數快照：每小時記一次，用來看熱度有沒有掉、抓投廣告的時機
async function snapInsights(env, s) {
  const st = store(env), g = graph(env, s), out = [];
  for (const r of (await st.listRules()).filter((r) => r.enabled && r.media?.mode === "specific" && (r.platform || "ig") === "ig"))
    for (const mid of r.media.ids) {
      // 沒有洞察報告權限：改抓貼文本身的讚數和留言數（觀看數只有洞察權限才拿得到）
      try { const d = await g.raw("GET", `/${mid}?fields=like_count,comments_count`); out.push({ mid, likes: d.like_count, comments: d.comments_count }); }
      catch (e) { if (!/does not exist/.test(e.message)) out.push({ mid, error: e.message }); }
    }
  const hist = JSON.parse((await st.getSettings()).insightHist || "[]");
  hist.push({ at: Date.now(), items: out });
  await st.setSettings({ insightHist: JSON.stringify(hist.filter((h) => h.items.some((x) => !x.error)).slice(-72)) });
  return out;
}

// 私訊關鍵字：對方直接私訊（例如「地圖」）就從追蹤確認那一步開始，照同一套流程給連結
async function handleDmKeyword(env, s, uid, text, mid, origin, receivedAt = Date.now()) {
  const st = store(env);
  if (mid && !(await st.markSeen("dm:" + mid))) return;
  const all = await st.listRules();
  // 按按鈕時 IG 也會冒出一則跟按鈕同名的文字訊息：那不是私訊關鍵字，按鈕那邊已經在處理
  const nz = (x) => String(x || "").normalize("NFKC").replace(/[\s\p{Extended_Pictographic}\u200d\ufe0f]/gu, "");
  const titles = new Set(all.flatMap((r) => [r.opening?.button, r.followGate?.button, r.followGate?.profile?.title, ...(r.link?.buttons || []).map((b) => b.title)]).filter(Boolean).map(nz));
  if (titles.has(nz(text))) return;
  // 只有開了「私訊關鍵字」的規則才算，而且整則私訊就是關鍵字本身（可加「我要／想要／給我」），聊天句子裡剛好提到不算
  const dmOn = (r) => r.dmKeyword === true;
  const bare = (x) => nz(x).replace(/[\p{P}\p{S}~～]/gu, "").toLowerCase();
  const msg = bare(text).replace(/^(我要|想要|給我|请给我|請給我|求)/, "");
  const rules = all.filter((r) => r.enabled && (r.platform || "ig") === "ig" && r.match?.mode !== "any" && dmOn(r))
    .sort((a, b) => ruleRank(a) - ruleRank(b));
  let rule = rules.find((r) => (r.match?.keywords || []).some((k) => bare(k) && bare(k) === msg));
  if (!rule) { // 之前留言過、但還沒拿到網址的人（例如擋陌生訊息的人）私訊提到關鍵字：也直接送
    const hit = rules.find((r) => (r.match?.keywords || []).some((k) => bare(k) && msg.includes(bare(k))));
    if (hit) {
      const st0 = store(env);
      const started = await st0.hasEvent(hit.id, "opening_dm", uid) || await st0.hasEvent(hit.id, "comment_match", uid);
      if (started && !(await st0.hasEvent(hit.id, "link_sent", uid))) rule = hit;
    }
  }
  if (!rule) return;
  // 按按鈕時 IG 可能同時送出一則同名文字訊息：一分鐘內剛處理過這個人就略過，避免重複回覆
  if ((await st.listEvents(200)).some((e) => e.ig_user === uid && Date.now() - e.ts < 60e3 && ["link_sent", "follow_ask", "opening_dm", "dm_request"].includes(e.type))) return;
  await new Promise((r) => setTimeout(r, 1500));
  if ((await st.listEvents(200)).some((e) => e.ig_user === uid && Date.now() - e.ts < 60e3 && ["link_sent", "follow_ask", "opening_dm", "dm_request"].includes(e.type))) return;
  await st.log({ rule_id: rule.id, type: "dm_request", ig_user: uid, detail: "私訊關鍵字：" + String(text).slice(0, 40) });
  return startFlowDm(env, s, rule, uid, null, origin);
}

// ---------------------------------------------------------------- admin auth
async function makeSession(env) {
  const exp = Date.now() + 30 * 864e5;
  return `${exp}.${await hmacHex(env.ADMIN_PASSWORD, "session:" + exp)}`;
}
async function isAuthed(req, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const m = (req.headers.get("cookie") || "").match(new RegExp(`${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [exp, sig] = m[1].split(".");
  if (!exp || Number(exp) < Date.now()) return false;
  return safeEq(sig, await hmacHex(env.ADMIN_PASSWORD, "session:" + exp));
}

function publicSettings(s, origin) {
  return {
    connected: !!s.token,
    igUsername: s.igUsername || null,
    igUserId: s.igUserId || null,
    profilePic: s.profilePic || null,
    tokenSavedAt: Number(s.tokenSavedAt) || null,
    tokenRefreshedAt: Number(s.tokenRefreshedAt) || null,
    hasAppSecret: !!s.appSecret,
    hasIgAppSecret: !!s.igAppSecret,
    unified: isUnified(s),
    apiVersion: s.apiVersion || DEFAULT_API_VER,
    verifyToken: s.verifyToken,
    callbackUrl: `${origin}/webhook`,
    lastWebhookAt: Number(s.lastWebhookAt) || null,
    webhookVerifiedAt: Number(s.webhookVerifiedAt) || null,
    privacyUrl: `${origin}/privacy`,
    wizard: pj(s.wizard, {}),
    unmappedAds: Object.entries(pj(s.unmappedAds, {})).map(([id, ts]) => ({ id, ts: Number(ts) || null })),
    adMap: pj(s.adMedia, {}),
    fbConnected: !!s.fbPageToken,
    fbPageId: s.fbPageId || null,
    fbPageName: s.fbPageName || null,
    fbPic: s.fbPic || null,
  };
}

async function ensureVerifyToken(st) {
  const s = await st.getSettings();
  if (!s.verifyToken) return st.setSettings({ verifyToken: "hook-" + randomToken(12) });
  return s;
}

async function connectAccount(env, st, token, igUserId) {
  const cur = await st.getSettings();
  const mode = /^EAA/.test(token) ? "unified" : "instagram";
  const s = { ...cur, token, mode, igUserId: igUserId || (mode === cur.mode ? cur.igUserId : "") };
  let g = graph(env, s);
  if (mode === "unified" && !s.igUserId) {
    const found = await g.discover();
    if (found.length === 1) s.igUserId = found[0].id;
    else throw new Error(found.length ? "找到多個 IG 帳號，請填 IG 帳號編號" : "請一併填入 IG 帳號編號（Meta 後台產生權杖那裡會顯示）");
    g = graph(env, s);
  }
  const me = await g.me();
  let subscribed = true, subErr = null;
  try { await g.subscribe(); } catch (e) { subscribed = false; subErr = e.message; }
  await st.setSettings({
    token, mode, igUserId: me.user_id || me.id, igUsername: me.username, profilePic: me.profile_picture_url || null,
    tokenSavedAt: Date.now(),
  });
  return { username: me.username, subscribed, subErr };
}

// Turn a system-user token (the IG one, or a new one with Page permissions) into a Page token.
async function connectPage(env, st, userToken, pageId) {
  const s = await st.getSettings();
  const token = userToken || (isUnified(s) ? s.token : "");
  if (!token) throw new Error("請先貼上粉專權杖（EAA 開頭）");
  const base = (env.GRAPH_BASE || "https://graph.facebook.com").replace(/\/$/, "");
  const ver = s.apiVersion || DEFAULT_API_VER;
  const get = async (path) => {
    const r = await fetch(`${base}/${ver}${path}`, { headers: { authorization: `Bearer ${token}` } });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.error) throw new Error(d?.error?.message || `HTTP ${r.status}`);
    return d;
  };
  let page;
  pageId = pageId || s.fbPageId || "";
  if (userToken) {
    // A Page token pasted directly: /me is the Page itself, no extra permission needed
    const me = await get("/me?fields=id,name&metadata=1").catch(() => null);
    if (me && me.metadata?.type === "page" && (!pageId || me.id === pageId)) {
      const acct = await get(`/${me.id}?fields=access_token`).catch(() => null);
      page = { id: me.id, name: me.name, access_token: acct?.access_token || userToken };
    }
    if (!page && pageId && !me) page = { id: pageId, name: s.fbPageName || "粉專", access_token: userToken };
    if (page) page.picture = await get(`/${page.id}/picture?redirect=0`).then((d) => ({ data: d.data })).catch(() => null);
  }
  if (page) {}
  else if (pageId) {
    page = await get(`/${pageId}?fields=id,name,access_token,picture{url}`);
    if (!page.access_token) throw new Error("這組是個人權杖，但拿不到粉專權杖：請在測試工具「用戶或粉絲專頁」選你的粉專，複製那組再貼");
  }
  else {
    const pages = ((await get("/me/accounts?fields=id,name,access_token,picture{url}&limit=50")).data || []).filter((p) => p.access_token);
    if (!pages.length) throw new Error("這組權杖看不到任何粉專，請確認系統用戶已指派粉專、權杖有勾 pages_messaging 等權限");
    if (pages.length > 1) throw new Error("找到多個粉專：" + pages.map((p) => `${p.name}（${p.id}）`).join("、") + "，請填粉專編號");
    page = pages[0];
  }
  if (!page.access_token) throw new Error("拿不到粉專權杖，請確認權杖有粉專的管理權限");
  const next = { fbPageId: page.id, fbPageName: page.name, fbPageToken: page.access_token, fbPic: page.picture?.data?.url || null };
  let subscribed = true, subErr = null;
  try { await fbGraph(env, { ...s, ...next }).subscribe(); } catch (e) { subscribed = false; subErr = e.message; }
  await st.setSettings(next);
  return { name: page.name, subscribed, subErr };
}

async function adminApi(req, env, url, origin) {
  const st = store(env);
  const path = url.pathname.replace(/^\/api/, "");
  const body = req.method === "POST" || req.method === "PUT" ? await req.json().catch(() => ({})) : null;

  if (path === "/state" && req.method === "GET") {
    const s = await ensureVerifyToken(st);
    if (s.origin !== origin) await st.setSettings({ origin }); // 排程補送時要用的網址
    const [rules, stats] = await Promise.all([st.listRules(), st.stats()]);
    return json({ settings: publicSettings(s, origin), rules: rules.map((r) => ({ ...r, stats: stats[r.id] || {} })) });
  }
  if (path === "/settings" && req.method === "POST") {
    const patch = {};
    if (typeof body.appSecret === "string" && body.appSecret.trim()) patch.appSecret = body.appSecret.trim();
    if (typeof body.igAppSecret === "string" && body.igAppSecret.trim()) patch.igAppSecret = body.igAppSecret.trim();
    if (typeof body.apiVersion === "string" && /^v\d+\.\d+$/.test(body.apiVersion.trim())) patch.apiVersion = body.apiVersion.trim();
    if (Object.keys(patch).length) await st.setSettings(patch);
    let account = null;
    if (typeof body.token === "string" && body.token.trim()) {
      try { account = await connectAccount(env, st, body.token.trim(), (body.igUserId || "").trim()); }
      catch (e) { return json({ error: "權杖無法使用：" + e.message }, 400); }
    }
    return json({ ok: true, account, settings: publicSettings(await st.getSettings(), origin) });
  }
  if (path === "/wizard" && req.method === "POST") {
    const w = { platform: ["ig", "fb", "both"].includes(body.platform) ? body.platform : null, done: {}, closed: !!body.closed, appId: /^\d{6,20}$/.test(String(body.appId || "").trim()) ? String(body.appId).trim() : null };
    for (const [k, v] of Object.entries(body.done || {})) if (/^[a-z0-9_]{1,12}$/.test(k) && v) w.done[k] = 1;
    await st.setSettings({ wizard: JSON.stringify(w) });
    return json({ ok: true, wizard: w });
  }
  if (path === "/fb-connect" && req.method === "POST") {
    try { return json({ ok: true, page: await connectPage(env, st, (body.token || "").trim(), (body.pageId || "").trim()) }); }
    catch (e) { return json({ error: "粉專無法連接：" + e.message }, 400); }
  }
  if (path === "/app-subscribe" && req.method === "POST") {
    // App-level webhook for Page events (feed = comments), set with the app access token.
    const s = await st.getSettings();
    const appId = String(body.appId || "").trim();
    if (!/^\d+$/.test(appId) || !s.appSecret) return json({ error: "需要 App 編號，且要先儲存應用程式密鑰" }, 400);
    const base = (env.GRAPH_BASE || "https://graph.facebook.com").replace(/\/$/, "");
    const ver = s.apiVersion || DEFAULT_API_VER;
    const tok = encodeURIComponent(`${appId}|${s.appSecret}`);
    const qs = new URLSearchParams({ object: "page", callback_url: `${origin}/webhook`, verify_token: s.verifyToken,
      fields: "feed,messages,messaging_postbacks", include_values: "true" });
    const r = await fetch(`${base}/${ver}/${appId}/subscriptions?${qs}&access_token=${tok}`, { method: "POST" });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.error) return json({ error: d?.error?.message || `HTTP ${r.status}` }, 400);
    const list = await (await fetch(`${base}/${ver}/${appId}/subscriptions?access_token=${tok}`)).json().catch(() => ({}));
    return json({ ok: true, subscriptions: (list.data || []).map((x) => ({ object: x.object, active: x.active, fields: (x.fields || []).map((f) => f.name) })) });
  }
  if (path === "/fb-disconnect" && req.method === "POST") {
    await st.setSettings({ fbPageId: null, fbPageName: null, fbPageToken: null, fbPic: null });
    return json({ ok: true });
  }
  if (path === "/resubscribe" && req.method === "POST") {
    const s = await st.getSettings();
    if (!s.token && !s.fbPageToken) return json({ error: "還沒連接帳號" }, 400);
    const errs = [];
    if (s.token) await graph(env, s).subscribe().catch((e) => errs.push("IG：" + e.message));
    if (s.fbPageToken) await fbGraph(env, s).subscribe().catch((e) => errs.push("FB：" + e.message));
    return errs.length ? json({ error: errs.join("；") }, 400) : json({ ok: true });
  }
  if (path === "/refresh-token" && req.method === "POST") {
    try { return json({ ok: true, ...(await refreshToken(env)) }); }
    catch (e) { return json({ error: e.message }, 400); }
  }
  if (path === "/media" && req.method === "GET") {
    const s = await st.getSettings();
    const fb = url.searchParams.get("platform") === "fb";
    if (fb ? !s.fbPageToken : !s.token) return json({ media: [] });
    try { return json({ media: (await (fb ? fbGraph(env, s) : graph(env, s)).media()).data || [] }); }
    catch (e) { return json({ error: e.message }, 400); }
  }
  if (path === "/backfill" && req.method === "POST") {
    // 補送：規則生效前或關鍵字沒對到而漏掉的留言（Meta 只允許留言後 7 天內私訊）
    const s = await st.getSettings();
    const rule = await st.getRule(String(body.ruleId || ""));
    if (!rule || (rule.platform || "ig") !== "ig" || rule.media?.mode !== "specific") return json({ error: "只能補送「指定貼文」的 IG 規則" }, 400);
    return json(await backfillRule(env, s, rule, new URL(req.url).origin, { dry: body.dry, seed: body.seed, only: body.only?.length ? new Set(body.only.map((x) => String(x).toLowerCase())) : null }));
  }
  if (path === "/map-ad" && req.method === "POST") { // 推廣廣告的留言來源 → 對應到原貼文
    const adId = String(body.adId || ""), mediaId = String(body.mediaId || "");
    if (!/^[\w-]+$/.test(adId) || !/^[\w-]+$/.test(mediaId)) return json({ error: "請選一支貼文" }, 400);
    const s = await st.getSettings();
    const map = pj(s.adMedia, {});
    for (const k of Object.keys(map)) map[k] = (map[k] || []).filter((x) => x !== adId);
    map[mediaId] = [...(map[mediaId] || []), adId].slice(-10);
    const un = pj(s.unmappedAds, {}); delete un[adId];
    await st.setSettings({ adMedia: JSON.stringify(map), unmappedAds: JSON.stringify(un) });
    const s2 = await st.getSettings(); let seeded = 0;
    for (const r of await st.listRules()) if (r.enabled && (r.platform || "ig") === "ig" && (r.media?.ids || []).includes(mediaId))
      try { await backfillRule(env, s2, r, new URL(req.url).origin, { dry: true, seed: true }); seeded++; } catch {}
    await st.log({ type: "backfill", detail: "廣告留言已對應到貼文" + (seeded ? "，漏掉的廣告留言已排進補送" : "") });
    return json({ ok: true, settings: publicSettings(s2, new URL(req.url).origin) });
  }
  if (path === "/send-flags" && req.method === "POST") {
    const s = await st.getSettings();
    const before = { noButtonTpl: s.noButtonTpl || "", fbNoButtonTpl: s.fbNoButtonTpl || "", msgPath: s.msgPath || "" };
    if (body.reset) await st.setSettings({ noButtonTpl: null, msgPath: null });
    return json({ before });
  }
  if (path === "/pending" && req.method === "GET") {
    return json({ pending: (await st.listPending()).map((p) => ({ username: p.username, ts: p.ts })) });
  }
  if (path === "/unmark-pr" && req.method === "POST") {
    if (!/^\d+$/.test(body.id || "")) return json({ error: "id 錯誤" }, 400);
    await st.unmarkSeen("pr:" + body.id); return json({ ok: true });
  }
  if (path === "/delete-our-reply" && req.method === "POST") {
    const s = await st.getSettings();
    if (!/^\d+$/.test(body.id || "")) return json({ error: "id 錯誤" }, 400);
    try { await graph(env, s).deleteComment(body.id); return json({ ok: true }); }
    catch (e) { return json({ error: e.message }, 400); }
  }
  if (path === "/our-replies" && req.method === "POST") {
    // 列出某人留言底下「我們自己」的回覆；dedupe=true 時，同一則留言底下多的刪掉只留最早一則
    const s = await st.getSettings();
    const rule = await st.getRule(String(body.ruleId || ""));
    const who = String(body.username || "").toLowerCase(), me = (s.igUsername || "").toLowerCase();
    if (!rule || !who) return json({ error: "缺少規則或帳號" }, 400);
    const g = graph(env, s), out = [];
    for (const mediaId of rule.media?.ids || []) {
      const list = await g.comments(mediaId, 500, "id,text,username,timestamp,replies{id,text,username,timestamp}");
      for (const c of list) {
        if ((c.username || "").toLowerCase() !== who) continue;
        const mine = (c.replies?.data || []).filter((r) => (r.username || "").toLowerCase() === me).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
        const row = { comment: c.text, at: c.timestamp, ours: mine.map((r) => ({ id: r.id, text: r.text, at: r.timestamp })), deleted: [] };
        if (body.dedupe) for (const r of mine.slice(1)) { await g.deleteComment(r.id); row.deleted.push(r.id); }
        out.push(row);
      }
    }
    return json({ comments: out });
  }
  if (path === "/resend-via-reply" && req.method === "POST") {
    const s = await st.getSettings();
    if (body.queue) { // 排到補送最前面，由排程每 3 分鐘先試
      const q = JSON.parse(s.priorityResend || "[]").filter((x) => x.username !== body.username);
      q.unshift({ ruleId: body.ruleId, username: body.username });
      await st.setSettings({ priorityResend: JSON.stringify(q) });
    }
    const r = await resendViaReply(env, s, String(body.ruleId || ""), String(body.username || ""), new URL(req.url).origin);
    if (r.ok && body.queue) await st.setSettings({ priorityResend: JSON.stringify(JSON.parse((await st.getSettings()).priorityResend || "[]").filter((x) => x.username !== body.username)) });
    return json(r, r.ok ? 200 : r.rateLimited ? 429 : 400);
  }
  if (path === "/public-reply" && req.method === "POST") {
    // 手動私訊過的人：補上留言底下的公開回覆（已回過就不重複）
    const s = await st.getSettings();
    const rule = await st.getRule(String(body.ruleId || ""));
    if (!rule) return json({ error: "找不到規則" }, 400);
    const want = new Set((body.usernames || []).map((x) => String(x).toLowerCase()));
    const texts = (rule.publicReply?.texts || []).filter((t) => t.trim());
    if (!texts.length) return json({ error: "這條規則沒有設定公開回覆文字" }, 400);
    const g = graph(env, s), out = { replied: [], skipped: [], errors: [] }, done = new Set();
    for (const mediaId of rule.media?.ids || []) {
      const list = await g.comments(mediaId, 500, "id,text,username,timestamp,from");
      for (const c of list) {
        const u = (c.username || "").toLowerCase();
        if (!want.has(u) || done.has(u) || !ruleMatches(rule, [mediaId], c.text, "ig")) continue;
        done.add(u);
        const uid = c.from?.id || "c" + c.id;
        if (await st.hasEvent(rule.id, "public_reply", uid)) { out.skipped.push(c.username); continue; }
        try {
          const r = await g.replyComment(c.id, pick(texts));
          if (r?.id) await st.markSeen("c:" + r.id);
          await st.log({ rule_id: rule.id, type: "public_reply", ig_user: uid, username: c.username, detail: "手動私訊後補回覆" });
          out.replied.push(c.username);
        } catch (e) { out.errors.push({ username: c.username, error: isRateLimit(e) ? "Meta 限流，稍後再試" : e.message }); }
      }
    }
    return json(out);
  }
  if (path === "/mark-manual" && req.method === "POST") {
    // 已手動私訊的人：記成「已送出」，補送和重送都會略過（usernames 空 = 目前所有待補名單）
    const s = await st.getSettings();
    const rule = await st.getRule(String(body.ruleId || ""));
    if (!rule) return json({ error: "找不到規則" }, 400);
    const want = new Set((body.usernames || []).map((x) => String(x).toLowerCase()));
    const marked = [];
    const mark = async (uid, name) => { await st.log({ rule_id: rule.id, type: "link_sent", ig_user: uid, username: name, detail: "手動私訊（略過自動補送）" }); marked.push(name); };
    const seen = new Set();
    for (const mediaId of rule.media?.ids || []) {
      const list = await graph(env, s).comments(mediaId, 500, "id,text,username,timestamp,from").catch(() => []);
      for (const c of list) {
        const u = (c.username || "").toLowerCase();
        if (!u || seen.has(u) || (want.size && !want.has(u)) || !ruleMatches(rule, [mediaId], c.text, "ig")) continue;
        const uid = c.from?.id || "c" + c.id;
        if ((await Promise.all(["opening_dm", "follow_ask", "link_sent"].map((t) => st.hasEvent(rule.id, t, uid)))).some(Boolean) && !(await st.hasEvent(rule.id, "error", uid))) continue;
        seen.add(u); await mark(uid, c.username);
      }
    }
    for (const e of await st.listEvents(1000)) { // 按了按鈕卻沒收到連結的人
      if (e.rule_id !== rule.id || e.type !== "error" || !e.ig_user || seen.has(e.ig_user)) continue;
      const name = e.username || e.ig_user;
      if (want.size && !want.has(String(name).toLowerCase())) continue;
      if (await st.hasEvent(rule.id, "link_sent", e.ig_user)) continue;
      seen.add(e.ig_user); await mark(e.ig_user, name);
    }
    return json({ marked });
  }
  if (path === "/retry-stuck" && req.method === "POST") {
    return json(await retryStuck(env, await st.getSettings(), new URL(req.url).origin, { dry: body.dry }));
  }
  if (path === "/hide-comment" && req.method === "POST") {
    const s = await st.getSettings();
    if (!/^\d+$/.test(body.commentId || "")) return json({ error: "缺少留言" }, 400);
    try { await graph(env, s).hideComment(body.commentId); return json({ ok: true }); }
    catch (e) { return json({ error: e.message }, 400); }
  }
  if (path === "/rules" && req.method === "POST") {
    const err = validateRule(body);
    if (err) return json({ error: err }, 400);
    return json({ rule: await st.saveRule(body) });
  }
  const del = path.match(/^\/rules\/([\w-]+)$/);
  if (del && req.method === "DELETE") return json({ ok: await st.deleteRule(del[1]) });
  if (path === "/debug-ig-msgs" && req.method === "GET") {
    const s = await st.getSettings();
    return json({ msgs: JSON.parse(s.igMsgLog || "[]") });
  }
  if (path === "/debug-fb" && req.method === "GET") {
    const s = await st.getSettings();
    return json({ at: s.lastFbHookAt || null, hook: s.lastFbHook || null });
  }
  if (path === "/debug-fb-conv" && req.method === "GET") {
    const s = await st.getSettings();
    const base = (env.GRAPH_BASE || "https://graph.facebook.com").replace(/\/$/, "");
    const r = await fetch(`${base}/${s.apiVersion || DEFAULT_API_VER}/${s.fbPageId}/conversations?platform=messenger&fields=updated_time,participants,messages.limit(3){message,from,created_time}&limit=3`, { headers: { authorization: `Bearer ${s.fbPageToken}` } });
    return json(await r.json());
  }
  if (path === "/events" && req.method === "GET") {
    return json({ events: await st.listEvents(Number(url.searchParams.get("limit")) || 100) });
  }
  return json({ error: "not found" }, 404);
}

function validateRule(r) {
  if (!r || typeof r !== "object") return "格式錯誤";
  if (!r.name?.trim()) return "請幫這個自動回覆取個名字";
  if (r.platform && !["ig", "fb"].includes(r.platform)) return "平台只能是 IG 或 FB";
  if (r.media?.mode === "specific" && !(r.media.ids || []).length) return "請至少選一支貼文或 Reels";
  if (r.match?.mode !== "any" && !(r.match?.keywords || []).some((k) => k.trim())) return "請至少填一個關鍵字";
  if (r.opening?.enabled && (!r.opening.text?.trim() || !r.opening.button?.trim())) return "開場私訊要有內容和按鈕文字";
  if (r.followGate?.enabled && (!r.followGate.text?.trim() || !r.followGate.button?.trim())) return "追蹤提醒要有內容和按鈕文字";
  if (!r.link?.text?.trim()) return "最後送出的私訊不能是空的";
  if (r.expiry?.enabled) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.expiry.until || "")) return "請選活動的最後一天";
    if (!r.expiry.text?.trim()) return "活動結束後傳的私訊不能是空的";
  }
  for (const b of r.link?.buttons || []) {
    if ((b.title || b.url) && !(b.title?.trim() && /^https?:\/\//.test(b.url || ""))) return "連結按鈕需要文字和以 https:// 開頭的網址";
  }
  return null;
}

async function refreshToken(env) {
  const st = store(env);
  const s = await st.getSettings();
  if (!s.token || isUnified(s)) return { skipped: true, neverExpires: isUnified(s) };
  const r = await graph(env, s).refresh();
  await st.setSettings({ token: r.access_token, tokenRefreshedAt: Date.now() });
  return { expiresIn: r.expires_in };
}

// ---------------------------------------------------------------- entry
// 補送：把「有符合關鍵字、但沒收過私訊」的留言補上（Meta 只允許留言後 7 天內私訊）。
// 遇到限流就停手，留給下一輪；max = 每輪最多送幾位。
async function backfillRule(env, s, rule, origin, { dry = false, max = 1000, only = null, seed = false } = {}) {
  const st = store(env);
  const g = graph(env, s), me = (s.igUsername || "").toLowerCase();
  const out = { sent: [], skipped: [], errors: [], stopped: false };
  const ad = pj(s.adMedia, {});
  const sources = rule.media.ids.flatMap((id) => [[id, id], ...(ad[id] || []).map((a) => [a, id])]); // [抓留言的 id, 原貼文 id]
  for (const [mediaId, origId] of sources) {
    let list;
    try { list = await g.comments(mediaId, 3000, "id,text,username,timestamp,from"); }
    catch { list = await g.comments(mediaId, 3000); }
    list.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)); // 先留言的先補
    for (const c of list) {
      const u = (c.username || "").toLowerCase();
      if (!u || u === me || (only && !only.has(u)) || !ruleMatches(rule, [mediaId, origId], c.text, "ig")) continue;
      if (Date.now() - Date.parse(c.timestamp) > 6.5 * 864e5) { out.skipped.push({ username: c.username, why: "超過 7 天" }); continue; }
      const uid = c.from?.id || "c" + c.id;
      const done = (await Promise.all(["opening_dm", "follow_ask", "link_sent"].map((t) => st.hasEvent(rule.id, t, uid)))).some(Boolean);
      if (done) { out.skipped.push({ username: c.username, why: "已經收過私訊" }); continue; }
      if (seed) await st.addPending({ comment_id: c.id, rule_id: rule.id, ig_user: uid, username: c.username, text: c.text, media_id: origId, ts: Date.parse(c.timestamp) });
      if (dry) { out.sent.push({ username: c.username, text: c.text }); continue; }
      if (out.stopped || out.sent.length >= max) { out.stopped = true; continue; }
      try {
        const r = await handleComment(env, s, { platform: "ig", commentId: c.id, fromId: c.from?.id, username: c.username, text: c.text, mediaIds: [mediaId, origId], force: true }, origin, null, Date.now());
        if (r === "ratelimit") { out.stopped = true; out.errors.push({ username: c.username, error: "Meta 限流，等下一輪" }); }
        else if (r) out.errors.push({ username: c.username, error: "送出失敗" });
        else out.sent.push({ username: c.username, text: c.text });
      } catch (e) { out.errors.push({ username: c.username, error: e.message }); }
    }
  }
  return out;
}

// 從自己的隊伍補送（不用每輪跟 Meta 抓留言清單，省額度）
async function drainPending(env, s, origin, { max = 15 } = {}) {
  const st = store(env), out = { sent: 0, stopped: false };
  for (const p of st.listPending ? await st.listPending() : []) {
    if (out.sent >= max) break;
    const rule = await st.getRule(p.rule_id);
    if (!rule || !rule.enabled) continue;
    if (Date.now() - p.ts > 6.5 * 864e5) { await st.removePending(p.comment_id); continue; }
    const done = (await Promise.all(["opening_dm", "follow_ask", "link_sent"].map((t) => st.hasEvent(rule.id, t, p.ig_user)))).some(Boolean);
    if (done) { await st.removePending(p.comment_id); continue; }
    const r = await handleComment(env, s, { platform: "ig", commentId: p.comment_id, fromId: /^c/.test(p.ig_user) ? undefined : p.ig_user, username: p.username, text: p.text, mediaIds: [p.media_id], force: true }, origin, null, Date.now());
    if (r === "ratelimit") { out.stopped = true; break; }
    if (r === "error") { await st.removePending(p.comment_id); continue; } // 非限流錯誤（例如帳號找不到、留言已刪）：不再重試，免得每輪浪費額度
    if (!r) out.sent++;
  }
  return out;
}

// 對方沒收到、又不開放私訊：用他另一則留言（含回覆串，取最新的）再發一次留言私訊，直接給連結
async function resendViaReply(env, s, ruleId, username, origin, step = "link") {
  const st = store(env);
  const rule = await st.getRule(ruleId);
  const who = username.toLowerCase();
  if (!rule || !who) return { error: "缺少規則或帳號" };
  const g = graph(env, s), cands = [];
  for (const mediaId of rule.media?.ids || []) {
    const list = await g.comments(mediaId, 500, "id,text,username,timestamp,from,replies{id,text,username,timestamp,from}");
    for (const c of list) for (const x of [c, ...(c.replies?.data || [])]) if ((x.username || "").toLowerCase() === who) cands.push(x);
  }
  cands.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  for (const c of cands) {
    if (!(await st.markSeen("pr:" + c.id))) continue; // 每則留言只能私訊一次
    const uid = c.from?.id || "c" + c.id;
    try {
      await sendStep(st, g, rule, step, { comment_id: c.id }, uid, c.username, origin);
      const texts = (rule.publicReply?.texts || []).filter((t) => t.trim());
      if (rule.publicReply?.enabled && texts.length) { // 在他這則留言底下回覆（用規則原本的回覆文字）
        try { const r = await g.replyComment(c.id, pick(texts)); if (r?.id) await st.markSeen("c:" + r.id); } catch {}
      }
      return { ok: true, via: c.text, at: c.timestamp };
    } catch (e) {
      if (isRateLimit(e)) { await st.unmarkSeen("pr:" + c.id); return { error: "Meta 限流，稍後再試", rateLimited: true }; }
      await st.log({ rule_id: rule.id, type: "error", ig_user: uid, username: c.username, detail: "重發失敗：" + e.message });
    }
  }
  return { error: "沒有可以用的新留言（每則留言只能私訊一次）", tried: cands.map((c) => ({ id: c.id, text: c.text })) };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const origin = env.PUBLIC_ORIGIN || url.origin;

    // Meta webhook verification
    if (url.pathname === "/webhook" && req.method === "GET") {
      const s = await store(env).getSettings();
      const ok = url.searchParams.get("hub.mode") === "subscribe" && s.verifyToken &&
        safeEq(url.searchParams.get("hub.verify_token") || "", s.verifyToken);
      if (ok) ctx.waitUntil(store(env).setSettings({ webhookVerifiedAt: Date.now() }));
      return ok ? new Response(url.searchParams.get("hub.challenge") || "") : new Response("forbidden", { status: 403 });
    }
    // Meta webhook events
    if (url.pathname === "/webhook" && req.method === "POST") {
      const receivedAt = Date.now();
      const raw = await req.arrayBuffer();
      const st = store(env);
      const s = await st.getSettings();
      const secrets = [s.appSecret, s.igAppSecret].filter(Boolean);
      if (secrets.length) { // Meta 應用程式密鑰或 Instagram 應用程式密鑰，任一符合就算
        const sig = (req.headers.get("x-hub-signature-256") || "").replace(/^sha256=/, "");
        let okSig = false;
        for (const k of secrets) if (safeEq(sig, await hmacHex(k, raw))) okSig = true;
        if (!okSig) {
          if (Date.now() - (Number(s.lastBadSigAt) || 0) > 600e3) {
            await st.setSettings({ lastBadSigAt: Date.now() });
            await st.log({ type: "error", detail: "收到 Meta 通知，但密鑰對不上：請到「設定」確認應用程式密鑰有沒有貼錯" });
          }
          return new Response("bad signature", { status: 401 });
        }
      }
      let body;
      try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return new Response("bad json", { status: 400 }); }
      ctx.waitUntil((async () => {
        await st.setSettings({ lastWebhookAt: Date.now() });
        await processWebhook(env, body, origin, receivedAt).catch((e) => st.log({ type: "error", detail: "處理通知失敗：" + e.message }));
      })());
      return new Response("EVENT_RECEIVED");
    }
    // Tracked link redirect
    const r = url.pathname.match(/^\/r\/([\w-]+)\/(\d)\/([^/]+)$/);
    if (r) {
      const st = store(env);
      const rule = await st.getRule(r[1]);
      const btn = rule?.link?.buttons?.[Number(r[2])];
      if (!btn?.url) return new Response("連結已失效", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      const igUser = decodeURIComponent(r[3]);
      ctx.waitUntil(st.getUser(igUser).then((u) =>
        st.log({ rule_id: rule.id, type: "click", ig_user: igUser, username: u?.username || null, detail: btn.title })));
      return Response.redirect(btn.url, 302);
    }

    // Admin
    if (url.pathname === "/api/login" && req.method === "POST") {
      if (!env.ADMIN_PASSWORD) return json({ error: "管理密碼還沒設定（Cloudflare 的 ADMIN_PASSWORD）" }, 503);
      const { password } = await req.json().catch(() => ({}));
      if (!safeEq(await hmacHex("pw", password || ""), await hmacHex("pw", env.ADMIN_PASSWORD))) {
        await new Promise((res) => setTimeout(res, 800));
        return json({ error: "密碼不對" }, 401);
      }
      return json({ ok: true }, 200, {
        "set-cookie": `${COOKIE}=${await makeSession(env)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${30 * 86400}`,
      });
    }
    if (url.pathname === "/api/logout" && req.method === "POST") {
      return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });
    }
    if (url.pathname.startsWith("/api/")) {
      if (!(await isAuthed(req, env))) return json({ error: "請先登入" }, 401);
      return adminApi(req, env, url, origin);
    }
    if (url.pathname === "/" || url.pathname === "/admin") {
      return new Response(ADMIN_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" },
      });
    }
    if (url.pathname === "/privacy") return new Response(privacyHtml(await store(env).getSettings()), { headers: { "content-type": "text/html; charset=utf-8" } });
    return new Response("not found", { status: 404 });
  },

  async scheduled(_ev, env, ctx) {
    if (_ev.cron === "*/2 * * * *") {
      // 每 2 分鐘：近 3 小時有「限流」失敗的規則，自動補送漏掉的人（每輪最多 15 位，避免再次限流）
      ctx.waitUntil((async () => {
        const st = store(env), s = await st.getSettings();
        if (!s.token || !(env.PUBLIC_ORIGIN || s.origin)) return;
        const origin0 = env.PUBLIC_ORIGIN || s.origin;
        if (new Date().getUTCMinutes() < 2) { try { await snapInsights(env, s); } catch {} }
        let q = JSON.parse(s.priorityResend || "[]");
        for (const item of [...q]) {
          const r = await resendViaReply(env, s, item.ruleId, item.username, origin0).catch((e) => ({ error: e.message }));
          if (r.rateLimited) return; // 限流：下一輪再從第一位開始
          q = q.filter((x) => x.username !== item.username);
          await st.setSettings({ priorityResend: JSON.stringify(q) });
          await st.log({ rule_id: item.ruleId, type: "backfill", username: item.username, detail: r.ok ? "優先重發成功" : "優先重發失敗：" + r.error });
        }
        try {
          const r2 = await retryStuck(env, s, env.PUBLIC_ORIGIN || s.origin, { max: 10 });
          if (r2.sent.length) await st.log({ type: "backfill", detail: `自動重送按鈕後續 ${r2.sent.length} 位` });
          // 已經在流程中的人優先：還有人卡在按鈕後面，就先不開始新的人，額度留給他們一口氣走完
          if (r2.stopped) return;
          const left = await retryStuck(env, s, origin0, { dry: true });
          if (left.sent.length) return;
        } catch (e) { await st.log({ type: "error", detail: "自動重送失敗：" + e.message }); }
        // 1) 從自己的隊伍補送（不抓留言清單，省額度）
        try {
          const d = await drainPending(env, s, origin0, { max: 15 });
          if (d.sent || d.stopped) await st.log({ type: "backfill", detail: `自動補送 ${d.sent} 位${d.stopped ? "（遇到限流，下一輪繼續）" : ""}` });
        } catch (e) { await st.log({ type: "error", detail: "自動補送失敗：" + e.message }); }
        // 2) 保險：每 30 分鐘抓一次留言清單，把漏網的人補進隊伍
        const m = new Date().getUTCMinutes();
        if (m % 30 < 2) {
          const recent = (await st.listEvents(300)).filter((e) => (e.type === "error" || e.type === "queued") && Date.now() - e.ts < 3 * 3600e3);
          const ids = new Set(recent.map((e) => e.rule_id).filter(Boolean));
          for (const r of await st.listRules()) if ((r.media?.ids || []).some((mid) => pj(s.adMedia, {})[mid]?.length)) ids.add(r.id); // 推廣中的貼文：廣告那邊的留言也要每 30 分鐘對一次
          for (const id of ids) {
            const rule = await st.getRule(id);
            if (!rule || !rule.enabled || (rule.platform || "ig") !== "ig" || rule.media?.mode !== "specific") continue;
            try { await backfillRule(env, s, rule, origin0, { dry: true, seed: true }); } catch {}
          }
        }
      })());
      return;
    }
    ctx.waitUntil((async () => {
      const st = store(env);
      try { await refreshToken(env); }
      catch (e) { await st.log({ type: "error", detail: "自動延長權杖失敗：" + e.message }); }
      await st.prune();
    })());
  },
};

const privacyHtml = (s) => {
  const u = s.igUsername ? `@${s.igUsername}` : "本帳號";
  const link = s.igUsername ? `<a href="https://www.instagram.com/${s.igUsername}/">${u}</a>` : u;
  return `<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>隱私權說明｜自動回覆</title>
<body style="font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 20px;line-height:1.8;color:#3B2F26;background:#FBF7F2">
<h1 style="font-size:22px">隱私權說明</h1>
<p>本服務由 Instagram ${link}${s.fbPageName ? `（Facebook 粉絲專頁「${s.fbPageName}」）` : ""} 自行經營，只用於自動回覆在本帳號貼文與 Reels 底下留言，或私訊本帳號的使用者。</p>
<p><b>我們處理的資料</b>：你的 Instagram 或 Facebook 使用者編號與名稱、你的留言內容、你是否追蹤 ${u}、你是否點了我們私訊中的連結。</p>
<p><b>用途</b>：判斷要回覆你哪些資訊、送出你索取的連結，以及統計自動回覆的成效。不會出售、出租或提供給第三方，也不會用於廣告投放。</p>
<p><b>保存</b>：資料存放在 Cloudflare 的伺服器，處理紀錄最長保存一年。</p>
<p><b>刪除資料</b>：如需刪除你的資料，請私訊 Instagram ${link}，我們會在 30 天內處理。</p>
</body></html>`;
};
