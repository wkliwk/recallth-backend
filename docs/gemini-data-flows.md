# Gemini data flows, consent design and minimisation (Refs #326)

Status: draft for owner review. Inventory is derived from code at commit `7db310a` (line numbers may drift). Vendor terms are NOT documented in this repo; every vendor claim below is marked UNVERIFIED.

## 1. Summary

- All AI features call the Google Gemini API through `@google/generative-ai` using one API key (`GOOGLE_GEMINI_API_KEY`). Models are set in `src/config/models.ts` (`gemini-2.5-flash`, `gemini-2.5-flash-lite`, fallback `gemini-2.0-flash`).
- No prompt contains the user's email, display name, user id, document `_id` or other direct identifier (verified by reading every prompt builder listed below; the chat prompt is now pinned by `src/__tests__/chatService.promptMinimisation.test.ts`). Health data is still sensitive personal data and is still indirectly identifying (free text, photos).
- There is no consent check anywhere before a Gemini call, and no `UserSettings` flag for AI processing. Every AI route is reachable by any authenticated user.
- `README.md` previously told operators to use a free-tier key. It now says production must use a paid tier. Which tier production actually uses is UNKNOWN (needs Ricky).

## 2. Inventory of Gemini calls

"Optional" = the user can use the app without triggering it. All routes require auth. None check consent.

### 2.1 Chat (highest exposure)

| Where | What leaves | Notes |
|---|---|---|
| `src/services/chatService.ts:289-420` (`buildSystemPrompt`), sent at `:35-43` (`startChat` + `sendMessage`) | Whole health profile: body (height, weight, age, sex, activity, body-composition goal), diet (incl. allergies), exercise, sleep, lifestyle (alcohol, smoking, stress), goals, **bloodwork values**, training goals, focus areas, sports background, **injuries (with notes)**, **`freeformNotes`**. Full active cabinet (name, type, dosage, frequency, timing, brand, purpose). Last 7 days journal, last 30 days side effects (limit 10), 14 days exercise (20), 7 days meals (50), dose logs (50), effect ratings. | Sent on every turn. Not optional per feature: it is what chat is. |
| `chatService.ts:836-857` | Last 20 stored chat messages as history, plus the new user message. | User free text may contain names, places, other people's data. |
| `chatService.ts:862-873` | Optional chat image, base64 inline (`src/routes/chat.ts:28-30` accepts it). | Photos may carry EXIF (location, device). No stripping in repo. |
| `chatService.ts:515-541` | Raw user message for profile-data extraction (`EXTRACTION` model). | Runs for each message. |
| `chatService.ts:682-684` | First 500 chars of the first user message for title/summary. | Background. |

### 2.2 Image / photo calls

| Where | What leaves |
|---|---|
| `src/routes/bloodwork.ts:482-507` | Lab report photo (inline base64). Highly sensitive: name, DOB, patient id may be printed on the report. |
| `src/routes/cabinet.ts:919-947` | Supplement/medication label photo. |
| `src/routes/cabinet.ts:1011-1063` | Product package photo (identify). |
| `src/routes/cabinet.ts:1114-1130` | User photo plus candidate web images (product-image matching). |
| `src/routes/cabinet.ts:1144-1145` | Product label text with Google Search grounding tool. Search queries are performed by Google. |
| `src/routes/nutrition.ts:682-703` | Nutrition label photo. |

### 2.3 Text calls built from profile / cabinet / logs

| Where (file:line of `generateContent`) | Fields in prompt |
|---|---|
| `src/routes/chat.ts:560-583` meal suggestions | body, diet, exercise, goals + cabinet name/type/dosage |
| `src/routes/chat.ts:630-654` post-workout | body, exercise, goals + cabinet name/type/dosage/timing |
| `src/routes/profile.ts:281-304` export report | body, diet, exercise, sleep, lifestyle, goals + cabinet incl. brand |
| `src/routes/recommendations.ts:49-79` | age, sex, goals, exercise, diet + cabinet names |
| `src/routes/insights.ts:129-154` daily brief | 7d journal incl. note excerpts (80 chars), side effects, bloodwork entries, supplements, goals |
| `src/routes/insights.ts:250-265` | journal summary + supplement names |
| `src/routes/insights.ts:410-426` monthly summary | dose/adherence + journal context |
| `src/routes/bloodwork.ts:209-252` and `:384-425` | bloodwork marker/value/unit/date, supplements (dosage, frequency), goals |
| `src/routes/digest.ts:138-156`, `src/routes/history.ts:371-389` | weekly journal averages, goal ratings, bloodwork count, supplements, primary goal |
| `src/routes/goals.ts:95-97, 140-152, 216-243` | goal text, check-in notes and history, cabinet summary |
| `src/routes/nutrition.ts:175-266, 541-564, 957-984, 1047-1077` | food description text; goals, conditions/restrictions, height, weight, age, sex, TDEE |
| `src/routes/exercise.ts:290-345, 430-474, 647-813` | workout text; exercise history and goals |
| `src/routes/cabinet.ts:80-120, 552-592, 842-869, 1224-1240, 1334-1353, 1464-1527, 1704-1739, 1814-1844, 1901-1925, 1969-1996, 2042-2057, 2106-2131, 2176-2183, 2265-2289` | supplement names/dosage, goals, age, sex, weight, diet, **allergies, conditions/intolerances (doctor-questions, :1969)**, stress, sleep quality, side-effect/reaction patterns, lifestyle times |
| `src/services/interactionChecker.ts:137-192` | cabinet item names (and dosages) |
| `src/services/wellnessScore.ts:239-249` | goal list + cabinet names |

### 2.4 Not user data

`src/routes/admin.ts:287-465` and `src/scripts/seedFoodItems.ts:194-225` send public product URLs/pages and a public PDF (admin tooling, no end-user data).

### 2.5 Other third parties (names only, for the privacy policy)

Open Food Facts (`src/services/offLookup.ts`, `src/routes/nutrition.ts:35`), iHerb/Pexels image search (`src/routes/cabinet.ts:700-740`) receive product/food names. Resend (password-reset email, `src/routes/auth.ts:221`) receives the email address. Hosting: Fly.io (app) and MongoDB Atlas (data). No analytics/Sentry SDK found.

## 3. Vendor terms (UNVERIFIED)

The repo documents none of these. Do not state any as fact in user-facing text until confirmed against current Google documentation and the production project's billing status.

- Whether production uses a paid-tier key or Vertex AI: UNKNOWN.
- Free-tier Gemini API terms allowing Google to use content to improve products, paid tier excluding it: UNVERIFIED (claim from issue #326).
- Retention period for prompts, abuse-monitoring logging, and whether Google Search grounding (`cabinet.ts:1144`) has extra terms: UNVERIFIED.
- Data region / residency, and cross-border transfer basis (users appear to be HK-based; PDPO and, if applicable, GDPR/PIPEDA): UNVERIFIED, needs legal input.
- Whether health data needs a Data Processing Addendum with Google: UNVERIFIED.

## 4. Recommended consent design (needs Ricky / lawyer review)

Principles: explicit, purpose-specific, off by default for new users, revocable, enforced server-side.

1. Per-feature opt-in, two tiers:
   - `ai.chat` and text insights (profile, cabinet, logs sent as text).
   - `ai.photos` (label, lab report, chat images sent as images).
   Optional third: `ai.webLookup` (Google Search grounding, OFF/iHerb/Pexels name lookups).
2. Stored on `UserSettings`: `aiConsent: { text: {granted, version, at}, photos: {...}, webLookup: {...} }`. Default not granted; record the disclosure `version` shown.
3. Server enforcement: one middleware/helper `requireAiConsent(scope)` called before every Gemini call; returns 403 `{ error: 'ai_consent_required', scope }` and makes no vendor request. Background jobs (title/summary, digests, wellness score) must skip silently without consent.
4. Revoke: toggling off stops all calls immediately. Add data-deletion path for already-stored AI outputs as a separate decision.
5. Re-prompt when the disclosure version changes (new vendor, new field category).

### Draft in-app disclosure (DRAFT, not legal advice)

EN:
> To answer you, Recallth sends the health information you've entered (such as your profile, supplements and medications, journal, bloodwork and any photos you choose) to Google's Gemini AI service. We do not send your name or email. [Retention and training statement: to be completed after vendor terms are confirmed.] AI answers are general information, not medical advice. You can turn this off at any time in Settings; AI features will stop working until you turn it back on.
> [ ] I agree to this for AI chat and insights  [ ] I agree to this for photo scanning

zh-TW:
> 為了回覆你,Recallth 會將你輸入的健康資料(例如個人檔案、保健品及藥物、日誌、驗血結果,以及你選擇上傳的相片)傳送到 Google 的 Gemini AI 服務。我們不會傳送你的姓名或電郵。[保留期限及是否用於訓練:待確認供應商條款後補充。] AI 回覆只屬一般資訊,並非醫療建議。你可以隨時在「設定」關閉此功能;關閉後 AI 功能將停止運作,直至你重新開啟。
> [ ] 我同意用於 AI 對話及分析  [ ] 我同意用於相片掃描

## 5. Minimisation list

Done in this PR (no behaviour change):
- Pinned the chat prompt's field allowlist with a test: no `_id`, `userId`, email, display name, `changeHistory` or cabinet notes reach Gemini (`buildSystemPrompt` is now exported for testing).
- README: production key must be paid tier; free key for synthetic dev data only.

Recommended, each needs a product decision (not done):
1. Chat sends `bloodwork`, `injuries`, `freeformNotes` on every turn (`chatService.ts:297-309`). Option: include only when the message is relevant (keyword/intent gate) or let the user mark fields "never share with AI".
2. Strip EXIF/metadata from all uploaded photos before sending (requires an image library such as `sharp`; new dependency and CPU cost on a small Fly machine).
3. Lab report OCR (`bloodwork.ts:482`): consider client-side crop/redaction of the patient header, or warn the user.
4. Chat history window of 20 messages (`chatService.ts:836`): reduce, or exclude messages containing images.
5. Journal notes are sent verbatim in chat and cut at 80 chars in the daily brief; consider omitting free-text notes outside chat.
6. `cabinet.ts:1969` (doctor questions) legitimately needs allergies/conditions; keep but cover under `ai.chat` consent text.
7. Use a paid/Vertex project with training excluded and a documented region; record tier and terms in this doc (no key values).
8. Do not log prompt bodies (currently only token counts are logged, via `[AI] ... task=` lines; keep it that way).

## 6. Open items needing Ricky

- Production Gemini tier and billing status.
- Approve consent model (scopes, default off) and disclosure wording; legal review of EN and zh-TW text.
- Decide minimisation items 1-5 above.
- Privacy policy update (Gemini, OFF/iHerb/Pexels, Resend, Fly.io, MongoDB Atlas) on web and mobile.
