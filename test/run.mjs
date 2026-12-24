// End-to-end flow test against `wrangler dev` + mock Graph API.
import crypto from "node:crypto";
const W = "http://127.0.0.1:8787", M = "http://127.0.0.1:9999";
let cookie = "";
const ok = (c, msg) => { if (!c) { console.error("FAIL:", msg); process.exitCode = 1; } else console.log("ok  ", msg); };
const api = async (p, opts = {}) => {
  const r = await fetch(W + "/api" + p, { method: opts.method || "GET", headers: { "content-type": "application/json", cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
  return { status: r.status, data: await r.json() };
};
const calls = async () => (await fetch(M + "/__calls")).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let SECRET = "appsecret123";
const hook = async (body, secret = SECRET) => {
  const raw = JSON.stringify(body);
  const sig = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  const r = await fetch(W + "/webhook", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": sig }, body: raw });
  await sleep(400); return r.status;
};
const comment = (id, from, text, media = "M1") => ({ object: "instagram", entry: [{ id: "17841400000000001", time: 1, changes: [{ field: "comments", value: { id, text, from: { id: from, username: "fan_" + from }, media: { id: media, media_product_type: "REELS" } } }] }] });
const postback = (from, payload, mid) => ({ object: "instagram", entry: [{ id: "17841400000000001", time: 1, messaging: [{ sender: { id: from }, recipient: { id: "17841400000000001" }, timestamp: 1, postback: { mid, title: "x", payload } }] }] });

ok((await api("/state")).status === 401, "admin API locked without login");
ok((await api("/login", { method: "POST", body: { password: "wrong" } })).status === 401, "wrong password rejected");
ok((await api("/login", { method: "POST", body: { password: "testpw" } })).status === 200, "login works");
const st = await api("/state");
ok(st.data.settings.verifyToken?.startsWith("hook-"), "verify token generated");
const vt = st.data.settings.verifyToken;
ok((await (await fetch(`${W}/webhook?hub.mode=subscribe&hub.verify_token=${vt}&hub.challenge=CH42`)).text()) === "CH42", "webhook verification echoes challenge");
ok((await fetch(`${W}/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=CH42`)).status === 403, "bad verify token rejected");

const conn = await api("/settings", { method: "POST", body: { token: "TOKEN1", appSecret: SECRET } });
ok(conn.data.account?.username === "myshop_demo" && conn.data.account.subscribed, "token connects + subscribes");
ok((await api("/media")).data.media.length === 1, "media list proxied");

const bad = await api("/rules", { method: "POST", body: { name: "x", media: { mode: "specific", ids: [] }, match: { mode: "keywords", keywords: ["a"] }, link: { text: "t" } } });
ok(bad.status === 400, "validation: no media selected -> " + bad.data.error);

const rule = (await api("/rules", { method: "POST", body: {
  name: "嵐山人力車", enabled: true, dmKeyword: true,
  media: { mode: "specific", ids: ["M1"] }, match: { mode: "keywords", keywords: ["人力車"] },
  publicReply: { enabled: true, texts: ["私訊你囉A", "私訊你囉B"] },
  opening: { enabled: true, text: "嗨～謝謝你的留言 ❤️", button: "領取訂位資訊" },
  followGate: { enabled: true, text: "快先追蹤起來", button: "我追蹤好了" },
  link: { text: "訂位連結來囉", buttons: [{ title: "查看訂位", url: "https://www.asoview.com/x" }] },
} })).data.rule;
ok(rule?.id, "rule saved");

ok((await hook(comment("C1", "U1", "我要 人力車!!🙏"), "wrongsecret")) === 401, "bad signature rejected");
await hook(comment("C1", "U1", "我要 人力車!!🙏"));
let c = await calls();
const reply = c.find((x) => x.path.includes("/C1/replies"));
ok(reply && ["私訊你囉A", "私訊你囉B"].includes(reply.body.message), "public reply sent (rotating text)");
const pr = c.find((x) => x.path.endsWith("/messages") && x.body.recipient.comment_id === "C1");
ok(pr && pr.body.message.attachment.payload.buttons[0].payload === "GO|" + rule.id, "private reply with opening button");
ok(pr.auth === "Bearer TOKEN1", "uses bearer token");

const before = (await calls()).length;
await hook(comment("C1", "U1", "人力車"));
ok((await calls()).length === before, "duplicate comment ignored");
await hook(comment("C2", "U2", "好漂亮"));
ok((await calls()).length === before, "non-matching comment ignored");
await hook(comment("C3", "U3", "人力車", "OTHER"));
ok((await calls()).length === before, "other media ignored");
await hook(comment("C4", "17841400000000001", "人力車"));
ok((await calls()).length === before, "own comment ignored");

// U1 taps button, not following -> follow ask
await hook(postback("U1", "GO|" + rule.id, "mid1"));
await sleep(4800); // 系統查到沒追蹤會等 4 秒再查一次
c = await calls();
let last = c.filter((x) => x.path.endsWith("/messages")).pop();
ok(last.body.recipient.id === "U1" && last.body.message.attachment.payload.text === "快先追蹤起來", "not following -> follow ask");
// U1 follows, taps again -> link
await fetch(M + "/__follow?id=U1");
await hook(postback("U1", "GO|" + rule.id, "mid2"));
c = await calls();
last = c.filter((x) => x.path.endsWith("/messages")).pop();
const btn = last.body.message.attachment.payload.buttons[0];
ok(last.body.message.attachment.payload.text === "訂位連結來囉" && btn.type === "web_url" && btn.url.startsWith(W + "/r/" + rule.id + "/0/U1"), "following -> tracked link sent");
// click
const red = await fetch(btn.url, { redirect: "manual" });
ok(red.status === 302 && red.headers.get("location") === "https://www.asoview.com/x", "click redirects to real link");
await sleep(300);

// fallback when button template rejected
await fetch(M + "/__rejectButton");
await hook(comment("C5", "U5", "人力車"));
c = await calls();
last = c.filter((x) => x.path.endsWith("/messages")).pop();
ok(last.body.message.attachment.payload.template_type === "generic" && last.body.recipient.comment_id === "C5", "falls back to generic template for private reply");

const st2 = await api("/state");
const s = st2.data.rules[0].stats;
ok(s.comment_match.n === 2 && s.link_sent.n === 1 && s.click.u === 1 && s.follow_ask.n === 1, "stats: " + JSON.stringify(s));
const ev = await api("/events");
ok(ev.data.events.length >= 6, "events listed: " + ev.data.events.length);
ok((await api("/refresh-token", { method: "POST" })).data.ok, "token refresh works");
ok((await (await fetch(W + "/privacy")).text()).includes("隱私權"), "privacy page served");
// ---- Unified Login (system-user token, graph.facebook.com style, addressed by IG id)
const uni = await api("/settings", { method: "POST", body: { token: "EAATOKEN", igUserId: "17841400000000001" } });
ok(uni.data.account?.username === "myshop_demo" && uni.data.settings.unified, "unified token connects with IG id");
c = await calls();
ok(c.some((x) => x.path.includes("/17841400000000001/subscribed_apps")), "unified subscribes via IG id");
ok((await api("/refresh-token", { method: "POST" })).data.neverExpires, "unified token is not refreshed");
await fetch(M + "/__follow?id=U9");
await hook(comment("C9", "U9", "人力車"));
c = await calls();
last = c.filter((x) => x.path.endsWith("/messages")).pop();
ok(last.path.includes("/17841400000000001/messages") && last.auth === "Bearer EAATOKEN", "unified sends via /{ig-id}/messages");
const noid = await api("/settings", { method: "POST", body: { token: "EAATOKEN2" } });
ok(noid.data.account?.username === "myshop_demo", "unified keeps known IG id when re-pasting token");
// ---- Facebook Page
const fbc = await api("/fb-connect", { method: "POST", body: {} });
ok(fbc.data.page?.name === "測試粉專" && fbc.data.page.subscribed, "FB page connects via system token + subscribes");
c = await calls();
ok(c.some((x) => x.path.includes("/PAGE1/subscribed_apps") && x.path.includes("feed") && x.auth === "Bearer PAGETOKEN"), "FB subscribes feed with page token");
const fm = (await api("/media?platform=fb")).data.media;
ok(fm.length === 2 && fm[0].id === "777", "FB media lists posts + reels");
const fbRule = (await api("/rules", { method: "POST", body: {
  name: "FB 京都", enabled: true, platform: "fb", media: { mode: "specific", ids: ["PAGE1_P1", "777"] }, match: { mode: "keywords", keywords: ["京都"] },
  publicReply: { enabled: true, texts: ["私訊你囉"] }, opening: { enabled: true, text: "嗨", button: "領取" },
  followGate: { enabled: true, text: "記得追蹤粉專", button: "我追蹤好了" }, link: { text: "給你", buttons: [{ title: "看", url: "https://example.com" }] } } })).data.rule;
const fbComment = (cid, from, text, post = "PAGE1_P1", permalink) => ({ object: "page", entry: [{ id: "PAGE1", time: 1, changes: [{ field: "feed", value: { item: "comment", verb: "add", comment_id: cid, post_id: post, from: from ? { id: from, name: "粉絲" + from } : undefined, message: text, created_time: 1, post: permalink ? { id: post, permalink_url: permalink } : undefined } }] }] });
const fbPost = (from, payload, mid) => ({ object: "page", entry: [{ id: "PAGE1", time: 1, messaging: [{ sender: { id: from }, recipient: { id: "PAGE1" }, timestamp: 1, postback: { mid, payload } }] }] });
const fbBefore = (await calls()).length;
await hook(fbComment("FC1", "PSID1", "我想要京都"));
c = (await calls()).slice(fbBefore);
const fdm = c.find((x) => x.path.endsWith("/PAGE1/messages"));
ok(fdm && fdm.body.recipient.comment_id === "FC1" && fdm.auth === "Bearer PAGETOKEN" && fdm.body.messaging_type === "RESPONSE", "FB private reply via page Messenger");
ok(fdm.body.message.attachment.payload.buttons[0].payload === "GO|" + fbRule.id, "FB opening button GO");
ok(c.some((x) => x.path.includes("/FC1/comments")), "FB public reply on comment");
ok(!c.some((x) => /\/PSID1(\?|$)/.test(x.path)), "FB never looks up follower status");
// IG rule must not fire for FB comment and vice versa
await hook(fbComment("FC2", "PSID2", "人力車"));
ok(!(await calls()).slice(fbBefore).some((x) => x.body?.recipient?.comment_id === "FC2"), "IG rule ignores FB comments");
// opening tap -> follow reminder with GF
let b2 = (await calls()).length;
await hook(fbPost("PSID1", "GO|" + fbRule.id, "fm1"));
c = (await calls()).slice(b2);
let msg = c.find((x) => x.path.endsWith("/PAGE1/messages"));
ok(msg?.body.recipient.id === "PSID1" && msg.body.message.attachment.payload.buttons.some((x) => x.payload === "GF|" + fbRule.id), "FB opening tap -> follow reminder (GF)");
ok(msg.body.message.attachment.payload.buttons.some((x) => x.type === "web_url" && /facebook\.com\/PAGE1/.test(x.url)), "follow reminder has 前往主頁 button");
b2 = (await calls()).length;
await hook(fbPost("PSID1", "GF|" + fbRule.id, "fm2"));
c = (await calls()).slice(b2);
msg = c.find((x) => x.path.endsWith("/PAGE1/messages"));
ok(msg && JSON.stringify(msg.body).includes("/r/" + fbRule.id + "/0/PSID1"), "FB 我追蹤好了 -> link sent");
// reel comment matched through permalink video id, anonymous commenter
b2 = (await calls()).length;
await hook(fbComment("FC3", null, "京都！", "PAGE1_999", "https://www.facebook.com/reel/777"));
c = (await calls()).slice(b2);
ok(c.some((x) => x.body?.recipient?.comment_id === "FC3"), "FB reel comment matches by video id, works without commenter");
// our own public reply echoed back is ignored
b2 = (await calls()).length;
await hook(fbComment("FC4", "PSID9", "私訊你囉"));
ok(!(await calls()).slice(b2).some((x) => x.path.endsWith("/messages")), "own public reply text ignored");
// page's own comment ignored
await hook(fbComment("FC5", "PAGE1", "京都"));
ok(!(await calls()).slice(b2).some((x) => x.body?.recipient?.comment_id === "FC5"), "page's own comment ignored");
// campaign past its end date: only the "ended" message goes out, with the kept button
{
  const { data } = await api("/rules", { method: "POST", body: { name: "過期活動", enabled: true, platform: "fb", media: { mode: "specific", ids: ["PAGE1_P9"] }, match: { mode: "keywords", keywords: ["過期"] },
    publicReply: { enabled: false, texts: [] }, opening: { enabled: true, text: "hi", button: "go" }, followGate: { enabled: false },
    link: { text: "code", buttons: [{ title: "A", url: "https://a.example" }, { title: "B", url: "https://b.example" }] },
    expiry: { enabled: true, until: "2020-01-01", text: "活動已結束", keep: [1] } } });
  ok(data.rule?.expiry?.until === "2020-01-01", "expiry saved");
  const b3 = (await calls()).length;
  await hook(fbComment("FC9", "PSID7", "過期了嗎", "PAGE1_P9"));
  const m = (await calls()).slice(b3).find((x) => x.body?.recipient?.comment_id === "FC9");
  const pl = m?.body?.message?.attachment?.payload;
  ok(pl && pl.text === "活動已結束" && pl.buttons.length === 1 && pl.buttons[0].title === "B" && pl.buttons[0].url.includes("/1/"), "expired rule sends ended message with kept button");
  ok((await api("/rules", { method: "POST", body: { ...data.rule, expiry: { enabled: true, until: "", text: "x" } } })).status === 400, "expiry needs a date");
}
ok((await api("/state")).data.settings.fbPageName === "測試粉專", "state exposes page");
ok((await api("/fb-disconnect", { method: "POST" })).data.ok && !(await api("/state")).data.settings.fbConnected, "FB disconnect");
{
  const base = { name: "補送測試", enabled: true, platform: "ig", media: { mode: "specific", ids: ["M1"], thumbs: [] }, match: { mode: "keywords", keywords: ["好想去"] },
    publicReply: { enabled: false, texts: ["", "", ""] }, opening: { enabled: false, text: "x", button: "y" }, followGate: { enabled: false, text: "x", button: "y" }, link: { text: "連結", buttons: [{ title: "t", url: "https://example.com" }] } };
  const saved = (await api("/rules", { method: "POST", body: base })).data.rule;
  const dry = (await api("/backfill", { method: "POST", body: { ruleId: saved.id, dry: true } })).data;
  ok(dry.sent.length === 1 && dry.sent[0].username === "fay", "backfill dry run finds only the matching, un-DM'd comment");
  const real = (await api("/backfill", { method: "POST", body: { ruleId: saved.id } })).data;
  ok(real.sent.length === 1 && !real.errors.length, "backfill sends");
  const again = (await api("/backfill", { method: "POST", body: { ruleId: saved.id, dry: true } })).data;
  ok(again.sent.length === 0, "backfill does not DM the same person twice");
  await api("/rules/" + saved.id, { method: "DELETE" });
}

// ---- DM keyword starts the flow (not following -> follow reminder)
{
  const dm = (from, text, mid) => ({ object: "instagram", entry: [{ id: "17841400000000001", time: 1, messaging: [{ sender: { id: from }, recipient: { id: "17841400000000001" }, timestamp: 1, message: { mid, text } }] }] });
  const evs = async (u) => (await api("/events?limit=500")).data.events.filter((e) => e.ig_user === u);
  await hook(dm("U77", "我要人力車", "dmm1"));
  await sleep(7000);
  let e77 = await evs("U77");
  ok(e77.filter((e) => e.type === "dm_request").length === 1 && e77.filter((e) => ["opening_dm", "follow_ask", "link_sent"].includes(e.type)).length === 1 && e77.some((e) => e.type === "opening_dm"), "DM keyword starts flow from the opening button, once: " + e77.map((e) => e.type).join(","));
  await hook(dm("U77", "我要人力車", "dmm1"));
  await sleep(2500);
  e77 = await evs("U77");
  ok(e77.filter((e) => e.type === "dm_request").length === 1, "same DM not processed twice");
  await hook(dm("U78", "你好", "dmm2"));
  await sleep(2500);
  ok(!(await evs("U78")).length, "non-keyword DM ignored");
  await hook(dm("U79", "上次坐人力車好好玩，下次再一起去！", "dmm3"));
  await sleep(2500);
  ok(!(await evs("U79")).length, "chat sentence that merely mentions the keyword is ignored");
}
{ // 推廣中的 Reel：留言掛在廣告 media id 上，原貼文 id 在 original_media_id
  const b = (await calls()).length;
  const adc = comment("CAD1", "UAD1", "人力車");
  adc.entry[0].changes[0].value.media = { id: "ADM9", original_media_id: "M1", ad_id: "123", media_product_type: "REELS" };
  await hook(adc);
  ok((await calls()).slice(b).some((x) => x.body?.recipient?.comment_id === "CAD1"), "comment on boosted Reel (ad media) still triggers private reply");
}
{ // 廣告留言沒有原貼文 id：後台出現待對應，選貼文對應後就會照規則回覆
  const adc = comment("CAD2", "UAD2", "人力車");
  adc.entry[0].changes[0].value.media = { id: "ADX7", media_product_type: "AD" };
  await hook(adc);
  await sleep(800);
  const st1 = (await api("/state")).data.settings;
  ok((st1.unmappedAds || []).some((a) => a.id === "ADX7"), "unmapped ad shows up in admin");
  const m = await api("/map-ad", { method: "POST", body: { adId: "ADX7", mediaId: "M1" } });
  ok(m.status === 200 && (m.data.settings.adMap.M1 || []).includes("ADX7") && !m.data.settings.unmappedAds.some((a) => a.id === "ADX7"), "map-ad links ad to post");
  const b = (await calls()).length;
  const adc2 = comment("CAD3", "UAD3", "人力車");
  adc2.entry[0].changes[0].value.media = { id: "ADX7", media_product_type: "AD" };
  await hook(adc2);
  await sleep(800);
  ok((await calls()).slice(b).some((x) => x.body?.recipient?.comment_id === "CAD3"), "after mapping, ad comment triggers private reply");
}
console.log(process.exitCode ? "\nSOME TESTS FAILED" : "\nALL PASSED");
