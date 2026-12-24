# IG／FB 留言自動私訊（基本版）

作者：鈴大小姐 [@bymissling](https://www.instagram.com/bymissling/)

有人在你的 IG 貼文／Reels 或 FB 粉專貼文留言關鍵字 → 自動公開回覆 → 私訊開場訊息和按鈕 →（IG 可選）確認有追蹤 → 送出連結。
架在你自己的 Cloudflare 帳號上，免費方案就能運作，不用月費。

## 一鍵安裝

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/bymissling/ig-fb-autoreply)

1. 按上面的按鈕，登入（或免費註冊）Cloudflare。
2. 連結你的 GitHub 帳號（沒有的話免費註冊一個）。
3. 在「ADMIN_PASSWORD」那格設一組後台密碼，記下來。
4. 按「建立並部署」，等 1～2 分鐘。
5. 打開完成畫面上的網址，用剛剛的密碼登入，跟著「設定精靈」把 IG 或 FB 粉專接上。

## 之後想請 AI 幫忙

安裝時，這份程式碼已經複製到你自己的 GitHub。之後請 AI（例如雲端版 Claude 或 Codex）改你 GitHub 上那份，改完 Cloudflare 會自動重新上線。給 AI 的說明在 `AI_SETUP.md`。

## 使用限制

© 鈴大小姐 @bymissling。個人免費使用；請保留後台與本頁的作者標示，不可販售或改作後販售。詳見 `LICENSE`。

## 給 AI 與開發者的備註

- `/` 後台（密碼：Cloudflare 的 Secret `ADMIN_PASSWORD`），內含設定精靈
- `/webhook` Meta 通知（comments、messages、messaging_postbacks、feed）
- `/r/...` 連結點擊統計後轉址
- `/privacy` 隱私權說明
- 每週一自動延長 IG 權杖；每 2 分鐘自動補送被 Meta 限流擋下的私訊
- 本機測試：`.dev.vars` 設 `ADMIN_PASSWORD=testpw`、`GRAPH_BASE=http://127.0.0.1:9999`，跑 `node test/mock-graph.mjs` 與 `npx wrangler dev --port 8787`，再 `npm test`
