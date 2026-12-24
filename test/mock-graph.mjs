// Fake graph.instagram.com for local testing. Records every call.
import http from "node:http";
const calls = [];
let following = new Set();
let rejectButtonTemplate = false;
http.createServer(async (req, res) => {
  let body = ""; for await (const c of req) body += c;
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/__calls") { res.end(JSON.stringify(calls)); return; }
  if (url.pathname === "/__follow") { following.add(url.searchParams.get("id")); res.end("ok"); return; }
  if (url.pathname === "/__rejectButton") { rejectButtonTemplate = true; res.end("ok"); return; }
  const call = { method: req.method, path: url.pathname + url.search, auth: req.headers.authorization, body: body ? JSON.parse(body) : null };
  calls.push(call);
  const send = (o, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  const p = url.pathname.replace(/^\/v\d+\.\d+/, "");
  if (p === "/me/accounts") return send({ data: [{ id: "PAGE1", name: "測試粉專", access_token: "PAGETOKEN", picture: { data: { url: "https://x/pg.jpg" } } }] });
  if (p === "/PAGE1/posts") return send({ data: [{ id: "PAGE1_P1", message: "京都", full_picture: "https://x/p1.jpg", permalink_url: "https://facebook.com/x/posts/1", created_time: "2026-11-20T00:00:00+0000" }] });
  if (p === "/PAGE1/video_reels") return send({ data: [{ id: "777", description: "大阪", picture: "https://x/v7.jpg", permalink_url: "https://facebook.com/reel/777", created_time: "2026-11-21T00:00:00+0000" }] });
  const ago = (min) => new Date(Date.now() - min * 60e3).toISOString().replace("Z", "+0000"); // 相對時間，測試資料不會過期
  if (p.endsWith("/comments") && req.method === "GET") return send({ data: [
    { id: "c1", username: "amy", text: "想帶這段 @bob 一起", timestamp: ago(60) },
    { id: "c2", username: "amy", text: "再留一次 @carl", timestamp: ago(59) },
    { id: "c3", username: "dan", text: "沒有標人", timestamp: ago(58) },
    { id: "c4", username: "myshop_demo", text: "謝謝大家 @amy", timestamp: ago(57) },
    { id: "c5", username: "eve", text: "@eve 標自己不算", timestamp: ago(56) },
    { id: "c6", username: "fay", text: "@gus 好想去", timestamp: ago(55) } ] });
  if (p.endsWith("/comments")) return send({ id: "FR" + calls.length });
  if (p === "/me" ) return send({ user_id: "17841400000000001", username: "myshop_demo", profile_picture_url: "https://x/p.jpg" });
  if (p === "/17841400000000001") return send({ id: "17841400000000001", username: "myshop_demo", profile_picture_url: "https://x/p.jpg" });
  if (p.endsWith("/subscribed_apps")) return send({ success: true });
  if (p.endsWith("/media")) return send({ data: [{ id: "M1", thumbnail_url: "https://x/1.jpg", caption: "人力車" }] });
  if (p.endsWith("/replies")) return send({ id: "R" + calls.length });
  if (p.endsWith("/messages")) {
    if (rejectButtonTemplate && call.body.message?.attachment?.payload?.template_type === "button") return send({ error: { message: "button template not supported", code: 100 } }, 400);
    return send({ recipient_id: "x", message_id: "m" + calls.length });
  }
  if (p === "/refresh_access_token") return send({ access_token: "NEWTOKEN", expires_in: 5184000 });
  const m = p.match(/^\/(\w+)$/);
  if (m) return send({ username: "fan_" + m[1], is_user_follow_business: following.has(m[1]) });
  send({ error: { message: "unknown " + p } }, 404);
}).listen(9999, () => console.log("mock on 9999"));
