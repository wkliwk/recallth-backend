import { Router, Response, Request } from 'express';
import mongoose, { Types } from 'mongoose';
import crypto from 'crypto';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { AuthRequest } from '../middleware/auth';
import { CabinetItem, CabinetItemType } from '../models/CabinetItem';
import { SharedStack, SHARE_DEFAULT_DAYS, SHARE_MAX_DAYS } from '../models/SharedStack';
import { FamilyMember } from '../models/FamilyMember';
import { SideEffect } from '../models/SideEffect';
import { HealthProfile } from '../models/HealthProfile';
import { MODELS } from '../config/models';
import { InsightCache } from '../models/InsightCache';
import { buildAiUsage } from '../utils/aiUsage';
import { parsePurchaseFields } from '../utils/purchase';
import { parseCabinetTextFields } from '../utils/cabinetText';
import { safeFetch, UnsafeUrlError } from '../utils/safeFetch';
import { resolveServableImageType } from '../utils/imageType';
import { rewrapImageUrl } from '../utils/imageUrl';
import { normalizeIdentify } from '../utils/identify';
import { pickProductImage, ImageChooser } from '../utils/pageImage';
import { parseReferences, buildReferences, Reference, MAX_REFERENCES } from '../utils/references';
import { normalizeDoseFields, composeLegacyDosage } from '../utils/dose';
import { logError } from '../utils/logger';
import { getCached, setCached } from '../models/AiCache';

async function resolveScopedUserId(
  ownerId: Types.ObjectId,
  memberId?: string
): Promise<Types.ObjectId | null> {
  if (!memberId) return ownerId;
  if (!Types.ObjectId.isValid(memberId)) return null;
  const member = await FamilyMember.findOne({ _id: memberId, ownerId }).lean();
  if (!member) return null;
  return member._id as Types.ObjectId;
}

const getGenAI = () => {
  const apiKey = process.env.GOOGLE_GEMINI_API_KEY;
  if (!apiKey) throw new Error('GOOGLE_GEMINI_API_KEY is not set');
  return new GoogleGenerativeAI(apiKey);
};

const router = Router();

// ─── Evidence scores cache (in-memory, 24-hour TTL per user) ─────────────────

interface EvidenceScore {
  name: string;
  level: 'A' | 'B' | 'C' | 'D';
  rationale: string;
}

const EVIDENCE_CACHE_TYPE = 'evidence_scores';

async function bustEvidenceCache(userId: string) {
  const { deleteCached } = await import('../models/AiCache');
  await deleteCached(EVIDENCE_CACHE_TYPE, userId);
}

// ─── Redundancy cache (in-memory, 1-hour TTL per user) ───────────────────────

interface RedundancyEntry {
  items: string[];
  nutrient: string;
  risk: 'low' | 'moderate' | 'high';
  explanation: string;
  recommendation: string;
}

const redundancyCache = new Map<string, { redundancies: RedundancyEntry[]; expiresAt: number }>();
const REDUNDANCY_TTL_MS = 60 * 60 * 1000; // 1 hour

function bustRedundancyCache(userId: string) {
  redundancyCache.delete(userId);
}

// ─── Chinese name translation helper ─────────────────────────────────────────

async function translateSupplementName(itemId: string, name: string): Promise<void> {
  try {
    const prompt = `Translate this supplement/medication name to Traditional Chinese (繁體中文). Return ONLY the Chinese name, nothing else. If it's already Chinese, return it as-is. Keep it short (1-4 characters preferred).

Name: ${name}

Examples: Creatine → 肌酸, Omega-3 → 魚油, Vitamin D → 維他命D, Magnesium → 鎂, Zinc → 鋅, Ashwagandha → 南非醉茄, Probiotics → 益生菌`;

    const model = getGenAI().getGenerativeModel({ model: MODELS.EXTRACTION });
    const result = await model.generateContent(prompt);
    const nameZh = result.response.text().trim();

    if (nameZh && nameZh !== name) {
      await CabinetItem.findByIdAndUpdate(itemId, { nameZh });
      console.log(`[AI] translated "${name}" → "${nameZh}" for item ${itemId}`);
    }
  } catch (err) {
    console.error(`[AI] name translation failed for ${name}:`, err);
  }
}

// ─── Research notes helper ────────────────────────────────────────────────────

async function generateResearchNotes(itemId: string, name: string, type: string): Promise<void> {
  try {
    const prompt = `You are a evidence-based health advisor. Provide a concise research summary for the supplement or medication below.

Name: ${name}
Type: ${type}

Return ONLY valid JSON (no markdown fences):
{
  "summary": string,       // 2-3 sentences: what it does, key benefits
  "commonDosage": string,  // e.g. "500–1000mg daily with meals"
  "cautions": string,      // e.g. "Avoid if on blood thinners. Consult a doctor if pregnant."
  "description": string,   // 1-2 sentences: what this product/compound is (e.g. "A naturally occurring amino acid derivative...")
  "ingredients": string    // comma-separated list of key active ingredients (e.g. "Creatine Monohydrate, Magnesium Stearate")
}

Important: Include a note that this is general information, not personalised medical advice.`;

    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);

    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    const parsed = JSON.parse(cleaned) as {
      summary: string;
      commonDosage: string;
      cautions: string;
      description?: string;
      ingredients?: string;
    };

    const updateFields: Record<string, unknown> = {
      researchNotes: {
        summary: parsed.summary,
        commonDosage: parsed.commonDosage,
        cautions: parsed.cautions,
        generatedAt: new Date(),
      },
    };
    if (parsed.description) updateFields.description = parsed.description;
    if (parsed.ingredients) updateFields.ingredients = parsed.ingredients;

    await CabinetItem.findByIdAndUpdate(itemId, updateFields);

    console.log(`[AI] research notes generated for item ${itemId} (${name})`);
  } catch (err) {
    // Non-fatal — item creation is not affected
    console.error(`[AI] research notes generation failed for ${name}:`, err);
  }
}

// POST /cabinet — add item
router.post('/', async (req: AuthRequest, res: Response): Promise<void> => {
  const ownerId = new Types.ObjectId(req.userId);
  const scopedUserId = await resolveScopedUserId(ownerId, req.query.memberId as string | undefined);
  if (!scopedUserId) {
    res.status(404).json({ success: false, data: null, error: 'Family member not found' });
    return;
  }

  const { name, type, dosage, frequency, timing, brand, notes, purpose, active, startDate, endDate, source, price, currency } = req.body;

  if (!name || typeof name !== 'string' || name.trim() === '') {
    res.status(400).json({ success: false, data: null, error: 'name is required' });
    return;
  }

  const validTypes: CabinetItemType[] = ['supplement', 'medication', 'vitamin'];
  if (!type || !validTypes.includes(type)) {
    res.status(400).json({ success: false, data: null, error: 'type must be one of: supplement, medication, vitamin' });
    return;
  }

  const purchase = parsePurchaseFields(req.body);
  if (!purchase.ok) {
    res.status(400).json({ success: false, data: null, error: purchase.error });
    return;
  }

  const text = parseCabinetTextFields(req.body);
  if (!text.ok) {
    res.status(400).json({ success: false, data: null, error: text.error });
    return;
  }

  const refs = req.body.references === undefined || req.body.references === null ? null : parseReferences(req.body.references);
  if (refs && !refs.ok) {
    res.status(400).json({ success: false, data: null, error: refs.error });
    return;
  }

  const item = await CabinetItem.create({
    userId: scopedUserId,
    name: name.trim(),
    type,
    dosage,
    frequency,
    timing,
    brand,
    notes,
    purpose: purpose ? String(purpose).trim().slice(0, 100) : undefined,
    active: active !== undefined ? active : true,
    startDate: startDate ? new Date(startDate) : new Date(),
    endDate: endDate ? new Date(endDate) : undefined,
    source: source || 'user_input',
    price: price !== undefined ? Number(price) : undefined,
    currency: currency || 'HKD',
    ...(purchase.value.purchasePrice != null ? { purchasePrice: purchase.value.purchasePrice } : {}),
    ...(purchase.value.purchaseDate != null ? { purchaseDate: purchase.value.purchaseDate } : {}),
    ...text.value,
    ...(refs && refs.ok && refs.value.length > 0 ? { references: refs.value } : {}),
  });

  res.status(201).json({
    success: true,
    data: { ...item.toObject(), interactions: [] },
    error: null,
  });

  bustEvidenceCache(String(req.userId));
  bustRedundancyCache(String(req.userId));

  // Fire-and-forget: research notes + Chinese name translation (non-blocking)
  const itemIdStr = (item._id as Types.ObjectId).toString();
  void generateResearchNotes(itemIdStr, item.name, item.type);
  void translateSupplementName(itemIdStr, item.name);
});

// GET /cabinet — list user's items with optional filters
router.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  const ownerId = new Types.ObjectId(req.userId);
  const scopedUserId = await resolveScopedUserId(ownerId, req.query.memberId as string | undefined);
  if (!scopedUserId) {
    res.status(404).json({ success: false, data: null, error: 'Family member not found' });
    return;
  }
  const query: Record<string, unknown> = { userId: scopedUserId, active: true };

  const validTypes: CabinetItemType[] = ['supplement', 'medication', 'vitamin'];
  if (req.query.type) {
    const typeParam = req.query.type as string;
    if (!validTypes.includes(typeParam as CabinetItemType)) {
      res.status(400).json({ success: false, data: null, error: 'type must be one of: supplement, medication, vitamin' });
      return;
    }
    query.type = typeParam;
  }

  if (req.query.active !== undefined) {
    if (req.query.active === 'true') {
      query.active = true;
    } else if (req.query.active === 'false') {
      query.active = false;
    } else {
      res.status(400).json({ success: false, data: null, error: 'active must be true or false' });
      return;
    }
  }

  if (req.query.search) {
    const regex = new RegExp(req.query.search as string, 'i');
    query['$or'] = [{ name: regex }, { brand: regex }, { type: regex }];
  }

  const items = await CabinetItem.find(query).sort({ createdAt: -1 }).lean();

  // Re-wrap imageUrls through the current host's proxy.
  // Stored URLs may be raw CDN URLs or old proxy URLs from a previous backend host
  // (e.g. Railway). Extract the raw URL in either case and re-wrap with current host.
  const proto = req.get('x-forwarded-proto') || req.protocol;
  const host = req.get('host');
  const currentBaseUrl = `${proto}://${host}`;

  const itemsWithComputed = items.map((item) => {
    const threshold = item.restockThresholdDays ?? 7;
    let daysSupplyRemaining: number | null = null;
    let lowSupplyWarning = false;
    if (item.quantityRemaining != null && item.dailyDoseCount != null && item.dailyDoseCount > 0) {
      daysSupplyRemaining = Math.floor(item.quantityRemaining / item.dailyDoseCount);
      lowSupplyWarning = daysSupplyRemaining <= threshold;
    }
    const imageUrl = rewrapImageUrl(item.imageUrl as string | undefined, currentBaseUrl);
    const now = new Date();
    const isPaused = item.pausedUntil != null && item.pausedUntil > now;
    return { ...item, daysSupplyRemaining, lowSupplyWarning, imageUrl, isPaused };
  });

  res.json({
    success: true,
    data: itemsWithComputed,
    error: null,
  });
});

// PUT /cabinet/:id — update item (PATCH semantics, owner only)
router.put('/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  const id = req.params['id'] as string;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ success: false, data: null, error: 'Invalid item id' });
    return;
  }

  const item = await CabinetItem.findById(id);
  if (!item) {
    res.status(404).json({ success: false, data: null, error: 'Item not found' });
    return;
  }

  if (item.userId.toString() !== req.userId) {
    res.status(403).json({ success: false, data: null, error: 'Forbidden' });
    return;
  }

  const allowedFields = ['name', 'type', 'dosage', 'frequency', 'timing', 'brand', 'notes', 'purpose', 'active', 'startDate', 'endDate', 'source', 'price', 'currency', 'purchasePrice', 'purchaseDate', 'quantityRemaining', 'dailyDoseCount', 'restockThresholdDays', 'description', 'ingredients', 'imageUrl', 'outOfStock', 'pausedUntil'] as const;
  type AllowedField = typeof allowedFields[number];

  const validTypes: CabinetItemType[] = ['supplement', 'medication', 'vitamin'];
  const updates: Partial<Record<AllowedField, unknown>> = {};

  const purchase = parsePurchaseFields(req.body);
  if (!purchase.ok) {
    res.status(400).json({ success: false, data: null, error: purchase.error });
    return;
  }

  // references: [] / null clears; an array replaces the list
  const refs = req.body.references === undefined ? null : req.body.references === null ? { ok: true as const, value: [] } : parseReferences(req.body.references);
  if (refs && !refs.ok) {
    res.status(400).json({ success: false, data: null, error: refs.error });
    return;
  }

  for (const field of allowedFields) {
    if (req.body[field] !== undefined) {
      if (field === 'type' && !validTypes.includes(req.body[field])) {
        res.status(400).json({ success: false, data: null, error: 'type must be one of: supplement, medication, vitamin' });
        return;
      }
      if (field === 'source' && !['user_input', 'ai_extracted'].includes(req.body[field])) {
        res.status(400).json({ success: false, data: null, error: 'source must be one of: user_input, ai_extracted' });
        return;
      }
      if (field === 'name' && (typeof req.body[field] !== 'string' || req.body[field].trim() === '')) {
        res.status(400).json({ success: false, data: null, error: 'name cannot be empty' });
        return;
      }
      if (field === 'purchasePrice' || field === 'purchaseDate') {
        updates[field] = purchase.value[field]; // validated; null clears
        continue;
      }
      if ((field === 'startDate' || field === 'endDate') && req.body[field] !== null) {
        updates[field] = new Date(req.body[field] as string);
      } else {
        updates[field] = req.body[field];
      }
    }
  }

  if (refs && refs.ok) (updates as Record<string, unknown>).references = refs.value;

  const nameChanged = updates.name !== undefined && updates.name !== item.name;
  const updated = await CabinetItem.findByIdAndUpdate(id, { $set: updates }, { new: true, runValidators: true });

  bustEvidenceCache(String(req.userId));
  bustRedundancyCache(String(req.userId));

  res.json({
    success: true,
    data: { ...updated!.toObject(), interactions: [] },
    error: null,
  });

  // Regenerate research notes + translation if name changed (fire-and-forget)
  if (nameChanged) {
    void generateResearchNotes(id, updated!.name, updated!.type);
    void translateSupplementName(id, updated!.name);
  }
});

// POST /cabinet/:id/refresh-research — manually trigger research notes regeneration
router.post('/:id/refresh-research', async (req: AuthRequest, res: Response): Promise<void> => {
  const id = req.params['id'] as string;

  if (!Types.ObjectId.isValid(id)) {
    res.status(400).json({ success: false, data: null, error: 'Invalid item id' });
    return;
  }

  const item = await CabinetItem.findById(id);
  if (!item) {
    res.status(404).json({ success: false, data: null, error: 'Item not found' });
    return;
  }

  if (item.userId.toString() !== req.userId) {
    res.status(403).json({ success: false, data: null, error: 'Forbidden' });
    return;
  }

  res.status(202).json({ success: true, data: { message: 'Research notes regeneration queued.' }, error: null });

  // Fire-and-forget
  void generateResearchNotes(id, item.name, item.type);
});

// POST /cabinet/:id/pause — pause a supplement for N days (or until a specific date)
router.post('/:id/pause', async (req: AuthRequest, res: Response): Promise<void> => {
  const id = req.params['id'] as string;
  if (!Types.ObjectId.isValid(id)) {
    res.status(400).json({ success: false, data: null, error: 'Invalid item id' });
    return;
  }
  const item = await CabinetItem.findById(id);
  if (!item) { res.status(404).json({ success: false, data: null, error: 'Item not found' }); return; }
  if (item.userId.toString() !== req.userId) { res.status(403).json({ success: false, data: null, error: 'Forbidden' }); return; }

  const { days, until } = req.body as { days?: number; until?: string };
  let pausedUntil: Date;
  if (until) {
    pausedUntil = new Date(until);
  } else if (days && Number.isFinite(days) && days > 0) {
    pausedUntil = new Date(Date.now() + days * 86_400_000);
  } else {
    res.status(400).json({ success: false, data: null, error: 'Provide days or until' });
    return;
  }

  const updated = await CabinetItem.findByIdAndUpdate(id, { $set: { pausedUntil } }, { new: true });
  res.json({ success: true, data: { ...updated!.toObject(), isPaused: true, pausedUntil: updated!.pausedUntil }, error: null });
});

// DELETE /cabinet/:id/pause — clear pause, resume supplement immediately
router.delete('/:id/pause', async (req: AuthRequest, res: Response): Promise<void> => {
  const id = req.params['id'] as string;
  if (!Types.ObjectId.isValid(id)) {
    res.status(400).json({ success: false, data: null, error: 'Invalid item id' });
    return;
  }
  const item = await CabinetItem.findById(id);
  if (!item) { res.status(404).json({ success: false, data: null, error: 'Item not found' }); return; }
  if (item.userId.toString() !== req.userId) { res.status(403).json({ success: false, data: null, error: 'Forbidden' }); return; }

  await CabinetItem.findByIdAndUpdate(id, { $unset: { pausedUntil: '' } });
  res.json({ success: true, data: { isPaused: false }, error: null });
});

// DELETE /cabinet/:id — soft delete (set active=false + endDate=now)
router.delete('/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  const id = req.params['id'] as string;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ success: false, data: null, error: 'Invalid item id' });
    return;
  }

  const item = await CabinetItem.findById(id);
  if (!item) {
    res.status(404).json({ success: false, data: null, error: 'Item not found' });
    return;
  }

  if (item.userId.toString() !== req.userId) {
    res.status(403).json({ success: false, data: null, error: 'Forbidden' });
    return;
  }

  bustEvidenceCache(String(req.userId));
  bustRedundancyCache(String(req.userId));

  // Soft delete: archive the item
  const hardDelete = req.query.hard === 'true';

  if (hardDelete) {
    await CabinetItem.findByIdAndDelete(id);
    res.json({
      success: true,
      data: { deleted: true, id },
      error: null,
    });
  } else {
    const archived = await CabinetItem.findByIdAndUpdate(
      id,
      { $set: { active: false, endDate: new Date() } },
      { new: true }
    );
    res.json({
      success: true,
      data: archived,
      error: null,
    });
  }
});

// POST /cabinet/share — create shareable link for active stack (128-bit token, expires, revocable)
router.post('/share', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { expiresInDays } = (req.body ?? {}) as { expiresInDays?: unknown };
    let days = SHARE_DEFAULT_DAYS;
    if (expiresInDays !== undefined) {
      if (typeof expiresInDays !== 'number' || !Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > SHARE_MAX_DAYS) {
        res.status(400).json({ success: false, error: `expiresInDays must be an integer between 1 and ${SHARE_MAX_DAYS}`, data: null });
        return;
      }
      days = expiresInDays;
    }

    const token = crypto.randomBytes(16).toString('hex'); // 128 bits, 32 hex chars
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    await SharedStack.create({ token, userId: new Types.ObjectId(req.userId), expiresAt });

    const frontendUrl = process.env.FRONTEND_URL ?? 'https://recallth-web.vercel.app';
    const shareUrl = `${frontendUrl}/shared-stack/${token}`;

    res.status(201).json({ success: true, error: null, data: { token, shareUrl, expiresAt: expiresAt.toISOString() } });
  } catch (err) {
    logError('[POST /cabinet/share]', err);
    res.status(500).json({ success: false, error: 'Failed to create share link', data: null });
  }
});

// DELETE /cabinet/share/:token — revoke a share link (owner only; others get the same 404)
router.delete('/share/:token', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const token = String(req.params.token);
    const revoked = await SharedStack.findOneAndUpdate(
      { token, userId: new Types.ObjectId(req.userId), revokedAt: null },
      { $set: { revokedAt: new Date() } },
    );
    if (!revoked) {
      res.status(404).json({ success: false, error: 'Shared stack not found', data: null });
      return;
    }
    res.json({ success: true, error: null, data: { revoked: true } });
  } catch (err) {
    logError('[DELETE /cabinet/share/:token]', err);
    res.status(500).json({ success: false, error: 'Failed to revoke share link', data: null });
  }
});

// GET /cabinet/shared/:token — view a shared stack. Revoked, expired and pre-expiry-era links return 404.
// NOTE: still mounted behind `authenticate` in index.ts (unchanged); no client uses it.
router.get('/shared/:token', async (req: Request, res: Response): Promise<void> => {
  try {
    const token = String(req.params.token);

    const shared = await SharedStack.findOne({
      token,
      revokedAt: null,
      expiresAt: { $gt: new Date() },
    }).lean();
    if (!shared) {
      res.status(404).json({ success: false, error: 'Shared stack not found', data: null });
      return;
    }

    const items = await CabinetItem.find({ userId: shared.userId, active: true })
      .select('name type dosage frequency timing brand')
      .lean();

    res.json({ success: true, error: null, data: { items } });
  } catch (err) {
    logError('[GET /cabinet/shared/:token]', err);
    res.status(500).json({ success: false, error: 'Failed to load shared stack', data: null });
  }
});

// GET /cabinet/budget-summary — monthly spend summary
router.get('/budget-summary', async (req: AuthRequest, res: Response): Promise<void> => {
  const items = await CabinetItem.find({ userId: req.userId, active: true, price: { $exists: true, $ne: null } }).lean();

  const priced = items.filter((i) => i.price !== undefined && i.price !== null);
  const totalMonthly = priced.reduce((sum, i) => sum + (i.price ?? 0), 0);

  res.json({
    success: true,
    error: null,
    data: {
      totalMonthly,
      currency: priced[0]?.currency ?? 'HKD',
      items: priced.map((i) => ({ name: i.name, price: i.price, currency: i.currency ?? 'HKD' })),
    },
  });
});

// POST /cabinet/ai-lookup — AI-powered product search and auto-fill
router.post('/ai-lookup', async (req: AuthRequest, res: Response): Promise<void> => {
  const { query } = req.body as { query?: string };

  if (!query || typeof query !== 'string' || query.trim().length < 2) {
    res.status(400).json({ success: false, data: null, error: 'query is required (min 2 chars)' });
    return;
  }

  try {
    const prompt = `You are a supplement and nutrition product expert. The user is searching for this product:

"${query.trim()}"

Return 3 product results that best match the query. Include the exact product if recognised, plus similar alternatives (different brands, sizes, or flavours).

Return ONLY a valid JSON array (no markdown fences):
[
  {
    "name": string,           // product name in English (e.g. "Whey Gold")
    "nameZh": string | null,  // product name in Traditional Chinese if applicable
    "brand": string | null,    // brand name (e.g. "PVL", "ON", "NOW Foods")
    "type": "supplement" | "medication" | "vitamin",
    "dosage": string | null,   // recommended serving size (e.g. "1 scoop (33g)", "2 capsules")
    "strength": string | null, // amount of active ingredient PER UNIT (e.g. "500 mg" per capsule)
    "unitForm": "capsule" | "tablet" | "softgel" | "gummy" | "scoop" | "drop" | "other" | null,
    "servingUnits": number | null, // how many units per dose according to the manufacturer's directions; null if you cannot find it — never assume 1
    "directions": string | null,   // the directions text servingUnits came from (e.g. "Adults: take 2 capsules daily with food"), null if not found
    "frequency": string | null, // recommended frequency (e.g. "Daily", "Post-workout")
    "timing": string | null,    // best time to take (e.g. "Post-workout", "Morning", "With meals")
    "description": string,      // 1-2 sentences describing the product
    "ingredients": string,       // key active ingredients, comma-separated
    "notes": string | null,     // any important notes (allergens, flavour variants, etc.)
    "imageUrl": string | null
  }
]

Rules:
- First result should be the closest match to the query
- Be specific — if user mentions a flavour, include it
- For dosage, use the standard recommended serving from the product label
- ingredients should list the main active compounds, not all inactive fillers
- For imageUrl: return null (images will be resolved separately)
- servingUnits/directions: only from the manufacturer's directions for THIS exact product and pack; if different pack sizes or products disagree, return null
- Return exactly 3 results`;

    const model = getGenAI().getGenerativeModel({
      model: MODELS.CHAT,
      tools: [{ googleSearch: {} } as any],
    });
    const result = await model.generateContent(prompt);

    const usage = result.response.usageMetadata;
    console.log(
      `[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=ai-lookup`
    );
    const aiUsage = buildAiUsage(MODELS.CHAT, usage?.promptTokenCount, usage?.candidatesTokenCount);

    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    let products: Record<string, unknown>[];
    try {
      const parsed = JSON.parse(cleaned);
      products = (Array.isArray(parsed) ? parsed : [parsed]).map((p: Record<string, unknown>) => ({
        ...p,
        ...normalizeDoseFields(p),
        directions: typeof p.directions === 'string' && p.directions.trim() ? p.directions.trim().slice(0, 300) : null,
      }));
    } catch {
      res.status(422).json({ success: false, data: null, error: 'Could not parse product info' });
      return;
    }

    // Resolve images from grounding metadata (shared across all results)
    const groundingMeta = (result.response.candidates?.[0] as any)?.groundingMetadata;
    const chunks: { web?: { uri?: string } }[] = groundingMeta?.groundingChunks || [];
    const redirectUrls = chunks
      .map((c) => c.web?.uri)
      .filter((u): u is string => !!u && u.startsWith('http'))
      .slice(0, 4);

    // Scrape og:image from grounding source pages (cache results)
    const scrapedImages: string[] = [];
    for (const redirectUrl of redirectUrls) {
      try {
        const pageRes = await safeFetch(redirectUrl, {
          timeoutMs: 5000,
          maxBytes: 1_500_000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
            'Accept': 'text/html',
          },
        });
        if (!pageRes.ok) continue;
        const html = pageRes.text();

        let candidateUrl: string | null = null;
        const ogMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
          || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
        if (ogMatch?.[1]) candidateUrl = ogMatch[1];
        if (!candidateUrl) {
          const twMatch = html.match(/<meta[^>]+(?:name|property)=["']twitter:image["'][^>]+content=["']([^"']+)["']/i);
          if (twMatch?.[1]) candidateUrl = twMatch[1];
        }
        if (!candidateUrl) {
          const ldMatch = html.match(/"image"\s*:\s*"(https?:\/\/[^"]+\.(?:jpg|png|webp)[^"]*)"/i);
          if (ldMatch?.[1]) candidateUrl = ldMatch[1];
        }
        if (!candidateUrl) continue;
        if (candidateUrl.startsWith('//')) candidateUrl = `https:${candidateUrl}`;
        candidateUrl = candidateUrl.replace(/^http:\/\//, 'https://');

        // Validate with GET + Range to check real image bytes (not HTML error pages returning 200).
        // candidateUrl comes from page HTML, so it goes through the same SSRF guard.
        const valRes = await safeFetch(candidateUrl, {
          timeoutMs: 4000,
          maxBytes: 16,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'image/*,*/*;q=0.8',
            'Referer': new URL(candidateUrl).origin + '/',
            'Range': 'bytes=0-3',
          },
        });
        const ct = valRes.headers['content-type'] || '';
        if (valRes.ok || valRes.status === 206) {
          // Check content-type OR first bytes for image magic numbers
          const buf = valRes.body;
          const isImage = ct.startsWith('image/')
            || (buf[0] === 0xFF && buf[1] === 0xD8) // JPEG
            || (buf[0] === 0x89 && buf[1] === 0x50) // PNG
            || (buf[0] === 0x52 && buf[1] === 0x49) // RIFF (WebP)
            || (buf[0] === 0x47 && buf[1] === 0x49); // GIF
          if (isImage) {
            scrapedImages.push(candidateUrl);
            console.log(`[AI-Lookup] scraped image: ${candidateUrl}`);
          }
        }
      } catch { /* skip */ }
    }

    // Assign scraped images to products; fallback to Open Food Facts
    let imgIdx = 0;
    for (const p of products) {
      p.imageUrl = null; // Clear any AI-hallucinated URLs
      if (imgIdx < scrapedImages.length) {
        p.imageUrl = scrapedImages[imgIdx++];
      }
    }

    // Fallback 1: Open Food Facts
    await Promise.all(
      products.map(async (p) => {
        if (p.imageUrl) return;
        try {
          const q = encodeURIComponent(`${p.brand || ''} ${p.name || ''}`.trim());
          const offUrl = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${q}&json=1&page_size=1&fields=image_url`;
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 3000);
          const resp = await fetch(offUrl, { signal: ctrl.signal });
          clearTimeout(t);
          if (!resp.ok) return;
          const data = await resp.json() as { products?: { image_url?: string }[] };
          const img = data.products?.[0]?.image_url;
          if (img && img.startsWith('https://')) {
            p.imageUrl = img;
            console.log(`[AI-Lookup] OFF fallback image: ${img}`);
          }
        } catch { /* skip */ }
      })
    );

    // Fallback 2: iHerb search (stable CDN images)
    await Promise.all(
      products.map(async (p) => {
        if (p.imageUrl) return;
        try {
          const q = encodeURIComponent(`${p.brand || ''} ${p.name || ''}`.trim());
          const searchUrl = `https://www.iherb.com/search?kw=${q}`;
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 5000);
          const resp = await fetch(searchUrl, {
            signal: ctrl.signal,
            headers: {
              'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              'Accept': 'text/html',
            },
          });
          clearTimeout(t);
          if (!resp.ok) return;
          const html = await resp.text();
          // iHerb product images are on cloudinary or their CDN
          const imgMatch = html.match(/https:\/\/cloudinary\.images-iherb\.com\/image\/upload\/[^"'\s]+/i)
            || html.match(/https:\/\/s3\.images-iherb\.com\/[^"'\s]+\.(?:jpg|png|webp)/i);
          if (imgMatch?.[0]) {
            p.imageUrl = imgMatch[0];
            console.log(`[AI-Lookup] iHerb fallback image: ${imgMatch[0]}`);
          }
        } catch { /* skip */ }
      })
    );

    // Wrap image URLs through our proxy to avoid CORS/Referer/UA issues
    const proto = req.get('x-forwarded-proto') || req.protocol;
    const host = req.get('host');
    const baseUrl = `${proto}://${host}`;
    for (const p of products) {
      if (p.imageUrl && typeof p.imageUrl === 'string') {
        p.imageUrl = `${baseUrl}/img/image-proxy?url=${encodeURIComponent(p.imageUrl as string)}`;
      }
    }

    res.json({ success: true, error: null, data: products, aiUsage });
  } catch (err) {
    console.error('[POST /cabinet/ai-lookup]', err);
    res.status(500).json({ success: false, data: null, error: 'Product lookup failed' });
  }
});

// POST /cabinet/url-lookup — identify product from a pasted URL
router.post('/url-lookup', async (req: AuthRequest, res: Response): Promise<void> => {
  const { url } = req.body as { url?: string };

  if (!url || typeof url !== 'string' || !/^https?:\/\/.+/.test(url.trim())) {
    res.status(400).json({ success: false, data: null, error: 'A valid http/https URL is required' });
    return;
  }

  try {
    // Fetch the page HTML through the SSRF guard (public http(s) hosts only, capped size/time)
    let html = '';
    try {
      const pageRes = await safeFetch(url.trim(), {
        timeoutMs: 8000,
        maxBytes: 1_500_000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
      if (!pageRes.ok) {
        res.status(422).json({ success: false, data: null, error: `Could not fetch URL (${pageRes.status})` });
        return;
      }
      const ctype = (pageRes.headers['content-type'] || '').toLowerCase();
      if (ctype && !ctype.includes('text/html') && !ctype.includes('application/xhtml')) {
        res.status(422).json({ success: false, data: null, error: 'That link is not a web page' });
        return;
      }
      html = pageRes.text();
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        res.status(400).json({ success: false, data: null, error: 'That link is not allowed' });
        return;
      }
      res.status(422).json({ success: false, data: null, error: 'Could not reach URL' });
      return;
    }

    // Extract structured signals from the HTML
    const getMetaContent = (pattern: RegExp) => html.match(pattern)?.[1]?.trim() ?? '';
    const ogTitle       = getMetaContent(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
                       || getMetaContent(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
    const ogDesc        = getMetaContent(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)
                       || getMetaContent(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i);
    const ogImage       = getMetaContent(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
                       || getMetaContent(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    const metaDesc      = getMetaContent(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    const pageTitle     = getMetaContent(/<title[^>]*>([^<]+)<\/title>/i);

    // Extract JSON-LD Product schema if present
    const ldMatch = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) ?? [];
    let ldProduct = '';
    for (const block of ldMatch) {
      const inner = block.replace(/<script[^>]*>/, '').replace(/<\/script>/, '').trim();
      if (inner.includes('"Product"') || inner.includes('"product"')) {
        ldProduct = inner.slice(0, 2000);
        break;
      }
    }

    // Strip tags and get first 2000 chars of visible text
    const visibleText = html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .slice(0, 2000);

    const pageSignals = [
      ogTitle      && `Title: ${ogTitle}`,
      ogDesc       && `OG Description: ${ogDesc}`,
      metaDesc     && `Meta Description: ${metaDesc}`,
      pageTitle    && `Page Title: ${pageTitle}`,
      ldProduct    && `JSON-LD: ${ldProduct}`,
      `Visible text excerpt: ${visibleText}`,
    ].filter(Boolean).join('\n');

    const prompt = `You are a supplement and medication product expert. Identify the product from this web page content and return structured data.

URL: ${url.trim()}

Page content:
${pageSignals}

Return ONLY a valid JSON object (no markdown fences):
{
  "name": string,            // product name in English
  "nameZh": string | null,   // name in Traditional Chinese if known
  "brand": string | null,
  "type": "supplement" | "medication" | "vitamin",
  "dosage": string | null,   // recommended serving size
  "frequency": string | null,
  "timing": string | null,
  "description": string,     // 1-2 sentence description
  "ingredients": string,     // key active ingredients, comma-separated
  "notes": string | null,
  "imageUrl": string | null  // set to null, image resolved separately
}

Rules:
- Extract exact product name from the page, not a generic name
- If you cannot identify a specific supplement or medication product, return { "error": "Not a product page" }`;

    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);

    const usage = result.response.usageMetadata;
    const aiUsage = buildAiUsage(MODELS.CHAT, usage?.promptTokenCount, usage?.candidatesTokenCount);

    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    let product: Record<string, unknown>;
    try {
      product = JSON.parse(cleaned);
    } catch {
      res.status(422).json({ success: false, data: null, error: 'Could not parse product info' });
      return;
    }

    if (product.error) {
      res.status(422).json({ success: false, data: null, error: product.error as string });
      return;
    }

    // Use og:image as imageUrl if present; wrap through proxy
    if (ogImage) {
      let imgUrl = ogImage.startsWith('//') ? `https:${ogImage}` : ogImage;
      imgUrl = imgUrl.replace(/^http:\/\//, 'https://');
      const proto = req.get('x-forwarded-proto') || req.protocol;
      const host = req.get('host');
      product.imageUrl = `${proto}://${host}/img/image-proxy?url=${encodeURIComponent(imgUrl)}`;
    }

    res.json({ success: true, error: null, data: product, aiUsage });
  } catch (err) {
    console.error('[POST /cabinet/url-lookup]', err);
    res.status(500).json({ success: false, data: null, error: 'URL lookup failed' });
  }
});

// POST /cabinet/scan — OCR a supplement bottle label via Gemini Vision
router.post('/scan', async (req: AuthRequest, res: Response): Promise<void> => {
  const { imageBase64, mimeType } = req.body as { imageBase64?: string; mimeType?: string };

  if (!imageBase64 || typeof imageBase64 !== 'string') {
    res.status(400).json({ success: false, data: null, error: 'imageBase64 is required' });
    return;
  }

  const validMimeTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
  const resolvedMime = (mimeType && validMimeTypes.includes(mimeType)) ? mimeType : 'image/jpeg';

  try {
    const model = getGenAI().getGenerativeModel({ model: MODELS.EXTRACTION });

    const prompt = `You are analysing a photo of a supplement or medication bottle label. Extract the following fields and return ONLY valid JSON.

Extract:
{
  "name": string,               // the FULL product name as printed, including product-line / variant / flavour words (e.g. "Advanced Absorption Turmeric", "グミサプリ 亜鉛＆マカ"); the brand goes in "brand", not here
  "brand": string | null,       // brand/manufacturer (e.g. "NOW Foods")
  "type": string,               // one of: "supplement", "medication", "vitamin"
  "strength": string | null,    // amount of active ingredient PER UNIT as printed, e.g. "500 mg", "1000 IU", "25 mcg"
  "unitForm": string | null,    // one of: "capsule", "tablet", "softgel", "gummy", "scoop", "drop", "other" — set it whenever the package shows the form (グミ/gummies → gummy, 錠/tablets → tablet, カプセル/capsules → capsule), even if no count is printed
  "servingUnits": number | null,// how many units to take per dose/serving — ONLY if the label's directions / supplement facts explicitly say so (e.g. "Take 2 capsules daily", "Serving size: 2 capsules")
  "bottleCount": number | null, // how many units are in the bottle (e.g. "120 capsules" -> 120)
  "ingredients": string | null  // key active ingredients, comma separated
}

Rules:
- "strength" is per capsule/tablet/etc. It is NOT how many to take and NOT the bottle count.
- "name" must keep distinguishing words: two different products from the same brand often differ only by the product line or form word (e.g. グミサプリ vs 瞬間サプリ). Do not shorten it to the ingredient alone.
- "servingUnits" must be null unless the label text itself states how many to take. Front-of-bottle photos usually do not — then it MUST be null. Never assume 1.
- "bottleCount" is the number of units in the container, never the serving size.
- If you cannot read the label clearly, extract what you can and set unclear fields to null
- "type" must be one of the three values above — default to "supplement" if unsure
- Do not invent values — only extract what is visibly on the label
- Return ONLY valid JSON, no markdown fences`;

    const result = await model.generateContent([
      prompt,
      { inlineData: { mimeType: resolvedMime, data: imageBase64 } },
    ]);

    const usage = result.response.usageMetadata;
    console.log(
      `[AI] model=${MODELS.EXTRACTION} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=label-scan`
    );
    const aiUsage = buildAiUsage(MODELS.EXTRACTION, usage?.promptTokenCount, usage?.candidatesTokenCount);

    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    let extracted: Record<string, unknown>;
    try {
      extracted = JSON.parse(cleaned) as Record<string, unknown>;
    } catch {
      res.status(422).json({ success: false, data: null, error: 'Could not parse label — try a clearer photo' });
      return;
    }

    const dose = normalizeDoseFields(extracted);
    const data = {
      name: extracted.name,
      brand: extracted.brand ?? null,
      type: extracted.type,
      ingredients: extracted.ingredients ?? null,
      ...dose,
      // Back-compat for older clients: "N unit(s) (strength each)" when the count is known, else the strength.
      dosage: composeLegacyDosage(dose, extracted.dosage),
    };

    res.json({ success: true, error: null, data, aiUsage });
  } catch (err) {
    console.error('[POST /cabinet/scan]', err);
    res.status(500).json({ success: false, data: null, error: 'Scan failed' });
  }
});

// POST /cabinet/identify — identify the exact product from its package photo (multimodal + Google Search grounding)
// and read the manufacturer's directions. Replaces guessing from OCR'd text; /ai-lookup stays as the text fallback.
router.post('/identify', async (req: AuthRequest, res: Response): Promise<void> => {
  const { imageBase64, mimeType, hint } = req.body as {
    imageBase64?: string;
    mimeType?: string;
    hint?: { name?: unknown; brand?: unknown; strength?: unknown };
  };

  if (!imageBase64 || typeof imageBase64 !== 'string') {
    res.status(400).json({ success: false, data: null, error: 'imageBase64 is required' });
    return;
  }

  const validMimeTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
  const resolvedMime = (mimeType && validMimeTypes.includes(mimeType)) ? mimeType : 'image/jpeg';

  const hintText = ['name', 'brand', 'strength']
    .map((k) => {
      const v = (hint as Record<string, unknown> | undefined)?.[k];
      return typeof v === 'string' && v.trim() ? `${k}: ${v.trim().slice(0, 120)}` : '';
    })
    .filter(Boolean)
    .join('; ');

  try {
    const model = getGenAI().getGenerativeModel({
      model: MODELS.CHAT,
      tools: [{ googleSearch: {} } as any],
    });

    const prompt = `You identify a retail health product (supplement, vitamin, OTC drug, eye drops, etc.) from a photo of its package.

Do this:
1. Read everything printed on the package: brand, product name in its original language, strength per unit, pack size, and any codes (UPC/EAN/JAN barcode digits, Health Canada NPN/DIN).
2. Use Google Search to find the manufacturer page or a major retailer/database page for this EXACT product and pack size. Search by the code if you can read one, otherwise by brand + exact product name + pack size.
3. From that page take the manufacturer's directions: how many units per dose and how often.
${hintText ? `\nA first label scan read: ${hintText}. Treat this only as a hint; trust the photo.\n` : ''}
Return ONLY a JSON object (no markdown):
{
  "nameOriginal": string,
  "nameEnglish": string | null,
  "brand": string | null,
  "strength": string | null,       // amount per unit as printed (or the main active)
  "unitForm": "capsule"|"tablet"|"softgel"|"gummy"|"scoop"|"drop"|"other"|null,
  "packSize": number | null,
  "servingUnits": number | null,   // units in ONE dose from the directions; null if not found
  "timesPerDay": number | null,    // how many doses per day
  "directions": string | null,     // the directions text, short
  "ingredients": string | null,    // the FULL ingredient list as the manufacturer prints it: "Per serving: <active ingredient> <amount>; ..." then "Other ingredients: <a>, <b>, ..."; include an allergen line only if it is part of the ingredient panel. null if not found
  "description": string | null,    // 1-2 plain sentences saying what the product is and its main stated benefit, in the manufacturer's own wording; null if not found
  "sourceUrl": string | null,      // the page you used
  "codeRead": string | null,       // barcode / NPN / JAN you read from the package, if any
  "match": "exact" | "likely" | "unsure"
}

Rules:
- servingUnits is per DOSE, never the daily total. "1 capsule with breakfast, 1 with lunch and 1 with dinner" = servingUnits 1, timesPerDay 3.
- If the directions give a range ("1-3 capsules"), servingUnits = null.
- Never assume 1. If you cannot find a page for this exact product, set match "unsure" and servingUnits null.
- Sources: prefer the manufacturer's official website; then major reputable retailers (e.g. Costco, iHerb, Shoppers Drug Mart, Walmart, Amazon brand stores) and official / regulatory databases (e.g. Health Canada LNHPD, DailyMed, FDA, Japan MHLW). Avoid blogs, affiliate or review sites, forums and user-generated listings for ingredients, directions and descriptions. "sourceUrl" must be the most reliable page you used.
- ingredients: if the ingredients / Supplement Facts panel is visible in the photo, read it from the photo; otherwise take it from the page you cited. Transcribe faithfully, do not write it from memory or from general knowledge; if you cannot find it, null. Keep amounts and units exactly as printed.
- description: use the manufacturer's wording, not your own marketing; null if not found.
- Only claim "exact" if the page is for this product and pack size; use "likely" for the same product in a different pack size or a close variant.`;

    // Generation is not deterministic: transcribing a full ingredient list can trip Gemini's RECITATION filter (the
    // candidate is blocked) and now and then the model answers with something that is not JSON. Try up to three times;
    // the last attempt drops ingredients/description so the product and its directions still come back.
    const corePrompt = prompt
      .split('\n')
      .filter((l) => !/"ingredients":|"description":|^- ingredients:|^- description:/.test(l))
      .join('\n');
    let parsed: Record<string, unknown> | undefined;
    let aiUsage: ReturnType<typeof buildAiUsage> | undefined;
    let lastErr: unknown;
    let chunks: Array<{ uri?: string; title?: string }> = [];
    for (const p of [prompt, prompt, corePrompt]) {
      try {
        const result = await model.generateContent([p, { inlineData: { mimeType: resolvedMime, data: imageBase64 } }]);
        const usage = result.response.usageMetadata;
        console.log(
          `[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=identify-photo`
        );
        aiUsage = buildAiUsage(MODELS.CHAT, usage?.promptTokenCount, usage?.candidatesTokenCount);
        const gm = (result.response.candidates?.[0] as any)?.groundingMetadata;
        const text = result.response.text().trim();
        const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
        try {
          parsed = JSON.parse(cleaned) as Record<string, unknown>;
          chunks = ((gm?.groundingChunks ?? []) as Array<{ web?: { uri?: string; title?: string } }>).map((c) => ({ uri: c.web?.uri, title: c.web?.title }));
          break;
        } catch {
          lastErr = undefined;
          console.warn('[identify] unparseable model output, retrying');
        }
      } catch (e) {
        if (!/RECITATION/i.test(String((e as Error)?.message ?? e))) throw e;
        lastErr = e;
        console.warn('[identify] blocked by RECITATION, retrying');
      }
    }
    if (!parsed) {
      if (lastErr) throw lastErr; // blocked every time → generic 500
      res.status(422).json({ success: false, data: null, error: 'Could not identify the product from this photo' });
      return;
    }

    const identified = normalizeIdentify(parsed);

    // Reference links: the cited page + the pages grounding consulted, resolved to their final URLs, classified by how
    // reliable the source is (official site first) and sorted. Bounded; never fails the request.
    let references: Reference[] = [];
    if (identified.usable) {
      references = await Promise.race<Reference[]>([
        buildReferences({ sourceUrl: identified.sourceUrl, chunks, brand: identified.brand }),
        new Promise<Reference[]>((resolve) => setTimeout(() => resolve([]), 5000)),
      ]);
      if (references.length === 0 && identified.sourceUrl) references = [{ url: identified.sourceUrl, title: 'Source', kind: 'other' }];
    }

    res.json({ success: true, error: null, data: { ...identified, references }, aiUsage });
  } catch (err) {
    console.error('[POST /cabinet/identify]', err);
    res.status(500).json({ success: false, data: null, error: 'Identify failed' });
  }
});

// Vision model that picks the best candidate picture (or none) by comparing with the user's own photo.
const geminiImageChooser: ImageChooser = async (photo, candidates, hint) => {
  const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
  const named = [hint.brand, hint.name].filter(Boolean).join(' ').slice(0, 160);
  const rules = `Choose the ONE candidate that best shows the FRONT of the SAME product (same brand, product name, variant / flavour / strength): clear, in focus, uncropped, ideally a clean packshot on a plain background.
Reject a candidate if it is a logo, banner, lifestyle or ambient photo, the back or side label, a nutrition-facts-only image, several products together, a different variant or pack size, or low quality.
Return ONLY JSON: {"best": <1-based index of the best candidate, or null if none qualifies>}. Prefer null over a wrong match.`;
  const parts: Array<string | { inlineData: { mimeType: string; data: string } }> = photo
    ? [
        `Image A is the user's own photo of a product package${named ? ` (read as: ${named})` : ''}. The images B1..B${candidates.length} below are candidate pictures taken from web pages about the product. ${rules} The product is the one in image A.`,
        'Image A:',
        { inlineData: { mimeType: photo.mime, data: photo.base64 } },
      ]
    : [`The product is: ${named || 'unknown'}. The images B1..B${candidates.length} below are candidate pictures taken from web pages about it. ${rules}`];
  candidates.forEach((c, i) => {
    parts.push(`B${i + 1}:`);
    parts.push({ inlineData: { mimeType: c.mime, data: c.base64 } });
  });
  const result = await model.generateContent(parts);
  const usage = result.response.usageMetadata;
  console.log(`[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=product-image`);
  const text = result.response.text().trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const best = (JSON.parse(text) as { best?: unknown }).best;
  return typeof best === 'number' && Number.isInteger(best) && best >= 1 && best <= candidates.length ? best - 1 : null;
};

// Other pages about the product (official site, reputable retailers) via a grounded search; used only when the
// pages we already have gave no picture. Resolved to final URLs and ranked official-first. Never throws.
async function findMorePages(name?: string, brand?: string): Promise<string[]> {
  const label = [brand, name].filter(Boolean).join(' ').trim().slice(0, 160);
  if (label.length < 3) return [];
  try {
    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT, tools: [{ googleSearch: {} } as any] });
    const result = await model.generateContent(`Find web pages that show the product "${label}" with its product photos: the manufacturer's official website first, then major reputable retailers (not blogs, forums or review sites). Reply with one short line naming the product.`);
    const usage = result.response.usageMetadata;
    console.log(`[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=product-pages`);
    const gm = (result.response.candidates?.[0] as any)?.groundingMetadata;
    const chunks = ((gm?.groundingChunks ?? []) as Array<{ web?: { uri?: string; title?: string } }>).map((c) => ({ uri: c.web?.uri, title: c.web?.title }));
    const refs = await buildReferences({ chunks, brand });
    return refs.slice(0, MAX_REFERENCES).map((r) => r.url);
  } catch (err) {
    console.error('[findMorePages]', err);
    return [];
  }
}

// POST /cabinet/product-image — a clear front-facing picture of the product from its reference pages, verified by a
// vision model against the user's photo. Returns { imageUrl } or { imageUrl: null }; never fails the client flow.
router.post('/product-image', async (req: AuthRequest, res: Response): Promise<void> => {
  const { imageBase64, mimeType, pageUrls, name, brand, excludeUrls } = req.body as {
    imageBase64?: string;
    mimeType?: string;
    pageUrls?: unknown;
    name?: unknown;
    brand?: unknown;
    excludeUrls?: unknown;
  };

  const hasName = typeof name === 'string' && name.trim().length >= 2;
  if ((imageBase64 !== undefined && typeof imageBase64 !== 'string') || (!imageBase64 && !hasName)) {
    res.status(400).json({ success: false, data: null, error: 'imageBase64 or name is required' });
    return;
  }
  const badUrl = (u: unknown) => typeof u !== 'string' || !/^https?:\/\//i.test(u) || u.length > 2000;
  const pages = pageUrls === undefined ? [] : pageUrls;
  if (!Array.isArray(pages) || pages.length > 4 || pages.some(badUrl)) {
    res.status(400).json({ success: false, data: null, error: 'pageUrls must be 0-4 http(s) URLs' });
    return;
  }
  const excluded = excludeUrls === undefined ? [] : excludeUrls;
  if (!Array.isArray(excluded) || excluded.length > 10 || excluded.some(badUrl)) {
    res.status(400).json({ success: false, data: null, error: 'excludeUrls must be up to 10 http(s) URLs' });
    return;
  }
  if (pages.length === 0 && !hasName) {
    res.status(400).json({ success: false, data: null, error: 'pageUrls or name is required' });
    return;
  }
  const validMimeTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
  const resolvedMime = (mimeType && validMimeTypes.includes(mimeType)) ? mimeType : 'image/jpeg';

  try {
    const picked = await Promise.race<string | null>([
      pickProductImage(
        { pageUrls: pages as string[], excludeUrls: excluded as string[], photo: imageBase64 ? { base64: imageBase64, mime: resolvedMime } : null, name: typeof name === 'string' ? name : undefined, brand: typeof brand === 'string' ? brand : undefined },
        { chooser: geminiImageChooser, morePages: () => findMorePages(typeof name === 'string' ? name : undefined, typeof brand === 'string' ? brand : undefined) },
      ),
      new Promise<string | null>((resolve) => setTimeout(() => resolve(null), 25000)),
    ]);
    let imageUrl: string | null = null;
    if (picked) {
      const proto = req.get('x-forwarded-proto') || req.protocol;
      imageUrl = `${proto}://${req.get('host')}/img/image-proxy?url=${encodeURIComponent(picked)}`;
    }
    res.json({ success: true, error: null, data: { imageUrl } });
  } catch (err) {
    console.error('[POST /cabinet/product-image]', err);
    res.json({ success: true, error: null, data: { imageUrl: null } });
  }
});

// GET /cabinet/deal-finder — AI buying tips for each active supplement
router.get('/deal-finder', async (req: AuthRequest, res: Response): Promise<void> => {
  const items = await CabinetItem.find({ userId: req.userId, active: true }).lean();

  if (items.length === 0) {
    res.json({ success: true, error: null, data: [] });
    return;
  }

  const supplementList = items.map((i) => `${i.name}${i.brand ? ` (${i.brand})` : ''}`).join('\n');

  const prompt = `You are a supplement buying advisor for Hong Kong shoppers. For each supplement below, give 1–2 practical buying tips for HK shoppers — best platform to buy from, typical price range in HKD, and any money-saving tips (e.g. buy in bulk, subscribe & save, iHerb coupon codes).

Supplements:
${supplementList}

Return ONLY valid JSON array. For each supplement, one object:
{
  "itemName": string,
  "tips": string,       // 1-2 sentences of practical advice
  "bestPlatform": string // e.g. "iHerb HK", "HKTVmall", "Mannings", "Watsons", "iHerb.com"
}

Do NOT include markdown fences. Return only the JSON array.`;

  try {
    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);

    const usage = result.response.usageMetadata;
    console.log(
      `[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=deal-finder`
    );
    const aiUsage = buildAiUsage(MODELS.CHAT, usage?.promptTokenCount, usage?.candidatesTokenCount);

    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    let tips: Array<{ itemName: string; tips: string; bestPlatform: string }>;
    try {
      tips = JSON.parse(cleaned) as typeof tips;
    } catch {
      res.status(422).json({ success: false, data: null, error: 'Could not parse AI response' });
      return;
    }

    res.json({ success: true, error: null, data: tips, aiUsage });
  } catch (err) {
    console.error('[GET /cabinet/deal-finder]', err);
    res.status(500).json({ success: false, data: null, error: 'Deal finder failed' });
  }
});

// GET /cabinet/reaction-insights — AI-powered pattern analysis of side effect logs
router.get('/reaction-insights', async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = new Types.ObjectId(req.userId);

  const logs = await SideEffect.find({ userId }).lean();

  if (logs.length === 0) {
    res.json({
      success: true,
      data: {
        insights: [],
        generatedAt: new Date().toISOString(),
        message: 'Log more reactions to unlock pattern insights.',
      },
      error: null,
    });
    return;
  }

  // Group by supplementName + symptom (normalised to lowercase)
  type GroupKey = string; // `${cabinetItemId}::${symptom_lower}`
  const groups = new Map<GroupKey, {
    cabinetItemId: string;
    symptom: string;
    dates: string[];
    ratings: number[];
  }>();

  // Resolve cabinetItemId → name using current cabinet items
  const itemIds = [...new Set(logs.map((l) => l.cabinetItemId.toString()))];
  const cabinetItems = await CabinetItem.find({ _id: { $in: itemIds } }).lean();
  const itemNameMap = new Map(cabinetItems.map((i) => [(i._id as Types.ObjectId).toString(), i.name]));

  for (const log of logs) {
    const itemId = log.cabinetItemId.toString();
    const symptomLower = log.symptom.toLowerCase().trim();
    const key: GroupKey = `${itemId}::${symptomLower}`;

    if (!groups.has(key)) {
      groups.set(key, { cabinetItemId: itemId, symptom: log.symptom, dates: [], ratings: [] });
    }
    const g = groups.get(key)!;
    g.dates.push(new Date(log.date).toISOString().slice(0, 10));
    g.ratings.push(log.rating);
  }

  // Only include groups with 2+ occurrences
  const qualifying = [...groups.values()].filter((g) => g.dates.length >= 2);

  if (qualifying.length === 0) {
    res.json({
      success: true,
      data: {
        insights: [],
        generatedAt: new Date().toISOString(),
        message: 'Log more reactions to unlock pattern insights.',
      },
      error: null,
    });
    return;
  }

  const patternList = qualifying.map((g) => {
    const name = itemNameMap.get(g.cabinetItemId) ?? 'Unknown supplement';
    const avgRating = (g.ratings.reduce((a, b) => a + b, 0) / g.ratings.length).toFixed(1);
    return `- Supplement: ${name} | Symptom: ${g.symptom} | Occurrences: ${g.dates.length} | Avg severity: ${avgRating}/5 | Dates: ${g.dates.join(', ')}`;
  }).join('\n');

  const prompt = `You are a health advisor analysing supplement reaction logs. For each pattern below, generate a plain-language insight and actionable recommendation. Be empathetic and practical. Do NOT give medical diagnoses. Always suggest consulting a healthcare provider for major concerns.

Patterns (2+ occurrences of same symptom with same supplement):
${patternList}

Return ONLY valid JSON array. Each object:
{
  "supplementName": string,
  "symptom": string,
  "occurrences": number,
  "insight": string,        // 1 sentence describing the pattern
  "recommendation": string, // 1-2 sentences of actionable advice
  "severity": "mild" | "moderate" | "major"
}

Do NOT include markdown fences. Return only the JSON array.`;

  try {
    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);

    const usage = result.response.usageMetadata;
    console.log(
      `[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=reaction-insights`
    );
    const aiUsage = buildAiUsage(MODELS.CHAT, usage?.promptTokenCount, usage?.candidatesTokenCount);

    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    let aiInsights: Array<{
      supplementName: string;
      symptom: string;
      occurrences: number;
      insight: string;
      recommendation: string;
      severity: 'mild' | 'moderate' | 'major';
    }>;
    try {
      aiInsights = JSON.parse(cleaned) as typeof aiInsights;
    } catch {
      res.status(422).json({ success: false, data: null, error: 'Could not parse AI response' });
      return;
    }

    // Enrich with loggedDates from the original groups
    const insights = aiInsights.map((ai) => {
      const match = qualifying.find(
        (g) =>
          (itemNameMap.get(g.cabinetItemId) ?? '').toLowerCase() === ai.supplementName.toLowerCase() &&
          g.symptom.toLowerCase() === ai.symptom.toLowerCase()
      );
      return {
        ...ai,
        loggedDates: match?.dates ?? [],
      };
    });

    res.json({
      success: true,
      data: {
        insights,
        generatedAt: new Date().toISOString(),
        aiUsage,
      },
      error: null,
    });
  } catch (err) {
    console.error('[GET /cabinet/reaction-insights]', err);
    res.status(500).json({ success: false, data: null, error: 'Reaction insights failed' });
  }
});

// GET /cabinet/schedule/optimized — AI-powered timing optimizer with interaction awareness
router.get('/schedule/optimized', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const ownerId = new Types.ObjectId(req.userId);
    const scopedUserId = await resolveScopedUserId(ownerId, req.query.memberId as string | undefined);
    if (!scopedUserId) {
      res.status(404).json({ success: false, data: null, error: 'Family member not found' });
      return;
    }

    const [items, profile] = await Promise.all([
      CabinetItem.find({ userId: scopedUserId, active: true }).lean(),
      HealthProfile.findOne({ userId: scopedUserId }).lean(),
    ]);

    if (items.length === 0) {
      res.json({
        success: true,
        error: null,
        data: {
          schedule: [],
          optimizationNotes: 'No active supplements in your cabinet.',
        },
      });
      return;
    }

    // Parse lifestyle params from query
    const wakeTime = (req.query.wakeTime as string | undefined) ?? '07:00';
    const sleepTime = (req.query.sleepTime as string | undefined) ?? '23:00';
    const mealTimesRaw = req.query.mealTimes as string | undefined;
    const mealTimes = mealTimesRaw
      ? mealTimesRaw.split(',').map((t) => t.trim()).filter(Boolean)
      : ['08:00', '13:00', '19:00'];
    const workoutTime = (req.query.workoutTime as string | undefined) ?? null;

    const hasCustomLifestyle = !!(req.query.wakeTime || req.query.sleepTime || req.query.mealTimes || req.query.workoutTime);

    // Build supplement context
    const supplementList = items
      .map((i) => {
        const parts = [`- ${i.name} (${i.type})`];
        if (i.dosage) parts[0] += `, dosage: ${i.dosage}`;
        if (i.timing) parts[0] += `, timing hint: ${i.timing}`;
        return parts[0];
      })
      .join('\n');

    // Build profile context
    const profileParts: string[] = [];
    if (profile?.body?.age) profileParts.push(`Age: ${profile.body.age}`);
    if (profile?.body?.sex) profileParts.push(`Sex: ${profile.body.sex}`);
    if (profile?.diet?.dietType) profileParts.push(`Diet: ${profile.diet.dietType}`);
    if (profile?.exercise?.intensity) profileParts.push(`Exercise intensity: ${profile.exercise.intensity}`);
    if (profile?.goals?.primary?.length) profileParts.push(`Health goals: ${profile.goals.primary.join(', ')}`);
    const profileContext = profileParts.length > 0 ? profileParts.join('\n') : 'Not provided';

    const prompt = `You are an expert nutritionist and supplement timing specialist. Your job is to create an optimised daily supplement schedule based on the user's active supplements and lifestyle.

User lifestyle:
- Wake time: ${wakeTime}
- Sleep time: ${sleepTime}
- Meal times: ${mealTimes.join(', ')}
${workoutTime ? `- Workout time: ${workoutTime}` : '- No workout scheduled'}
${hasCustomLifestyle ? '' : '\nNote: No lifestyle params provided — use the times above as sensible defaults.'}

User health profile:
${profileContext}

Active supplements:
${supplementList}

Scheduling rules to apply:
1. Fat-soluble vitamins (A, D, E, K) MUST be taken with a meal containing fat
2. Calcium and iron should NOT be taken together — separate by at least 2 hours
3. Magnesium is best taken 30–60 minutes before bed to aid sleep
4. Vitamin C enhances iron absorption — consider pairing them
5. B vitamins are best taken in the morning to avoid disrupting sleep
6. Probiotics are best on an empty stomach (30 min before meals) or with food per product type
7. Fish oil / omega-3s should be taken with meals to reduce GI upset and improve absorption
8. Zinc should not be taken with calcium or iron
9. Caffeine-containing supplements (e.g. green tea extract) should be taken in the morning
10. Pre-workout supplements should be timed 30 min before workout
11. If no specific conflicts apply, spread supplements across meals to reduce GI load

Create 3–6 time slots across the day. Each slot should have a specific time (based on the user's lifestyle) and a descriptive label. Assign each supplement to the most appropriate slot with a plain-English reason.

Return ONLY valid JSON (no markdown fences):
{
  "schedule": [
    {
      "time": string,
      "label": string,
      "supplements": [
        {
          "id": string,
          "name": string,
          "dosage": string | null,
          "reason": string
        }
      ]
    }
  ],
  "optimizationNotes": string
}

Rules:
- "id" must be exactly the supplement id provided below
- "time" must be in HH:MM 24-hour format
- "label" should be descriptive, e.g. "Morning (with breakfast)", "Before bed"
- "reason" should be 1 sentence explaining WHY this timing — mention conflicts, absorption, food requirements
- "optimizationNotes" is a 2-3 sentence summary of the key timing decisions, especially any conflicts resolved
- Every active supplement must appear in exactly one slot
- Sort slots chronologically by time
- This is general information, not personalised medical advice

Supplement IDs for reference:
${items.map((i) => `- id: ${(i._id as Types.ObjectId).toString()} | name: ${i.name}`).join('\n')}`;

    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);

    const usage = result.response.usageMetadata;
    console.log(
      `[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=schedule-optimizer`
    );

    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    type OptimizedSupplement = {
      id: string;
      name: string;
      dosage: string | null;
      reason: string;
    };

    type OptimizedSlot = {
      time: string;
      label: string;
      supplements: OptimizedSupplement[];
    };

    type OptimizedSchedule = {
      schedule: OptimizedSlot[];
      optimizationNotes: string;
    };

    let parsed: OptimizedSchedule;
    try {
      parsed = JSON.parse(cleaned) as OptimizedSchedule;
    } catch {
      res.status(422).json({ success: false, data: null, error: 'Could not parse AI response' });
      return;
    }

    // Validate every item is accounted for — if any are missing, note it
    const scheduledIds = new Set(
      parsed.schedule.flatMap((slot) => slot.supplements.map((s) => s.id))
    );
    const missingItems = items.filter((i) => !scheduledIds.has((i._id as Types.ObjectId).toString()));
    if (missingItems.length > 0) {
      const missingNames = missingItems.map((i) => i.name).join(', ');
      parsed.optimizationNotes += ` Note: ${missingNames} could not be scheduled — please review their timing manually.`;
    }

    res.json({
      success: true,
      error: null,
      data: parsed,
    });
  } catch (err) {
    console.error('[GET /cabinet/schedule/optimized]', err);
    res.status(500).json({ success: false, data: null, error: 'Schedule optimization failed' });
  }
});

// GET /cabinet/restock-alerts — items with low supply warning
router.get('/restock-alerts', async (req: AuthRequest, res: Response): Promise<void> => {
  const ownerId = new Types.ObjectId(req.userId);
  const scopedUserId = await resolveScopedUserId(ownerId, req.query.memberId as string | undefined);
  if (!scopedUserId) {
    res.status(404).json({ success: false, data: null, error: 'Family member not found' });
    return;
  }

  const items = await CabinetItem.find({ userId: scopedUserId, active: true }).lean();

  const alerts = items
    .filter((item) => {
      if (item.quantityRemaining == null || item.dailyDoseCount == null || item.dailyDoseCount <= 0) return false;
      const daysSupply = Math.floor(item.quantityRemaining / item.dailyDoseCount);
      const threshold = item.restockThresholdDays ?? 7;
      return daysSupply <= threshold;
    })
    .map((item) => ({
      id: (item._id as Types.ObjectId).toString(),
      name: item.name,
      daysSupplyRemaining: Math.floor(item.quantityRemaining! / item.dailyDoseCount!),
      quantityRemaining: item.quantityRemaining!,
    }));

  res.json({ success: true, data: { alerts }, error: null });
});

// GET /cabinet/schedule — group active items by time-of-day slot
router.get('/schedule', async (req: AuthRequest, res: Response): Promise<void> => {
  const ownerId = new Types.ObjectId(req.userId);
  const scopedUserId = await resolveScopedUserId(ownerId, req.query.memberId as string | undefined);
  if (!scopedUserId) {
    res.status(404).json({ success: false, data: null, error: 'Family member not found' });
    return;
  }

  const items = await CabinetItem.find({ userId: scopedUserId, active: true }).lean();

  type Slot = 'morning' | 'afternoon' | 'evening' | 'night' | 'anytime';

  const SLOT_KEYWORDS: Record<Slot, string[]> = {
    morning: ['morning', 'am', 'wake up', 'breakfast', 'with breakfast', 'empty stomach', 'post-workout', 'after workout', 'post workout'],
    afternoon: ['afternoon', 'lunch', 'with lunch', 'midday', 'noon'],
    evening: ['evening', 'dinner', 'pm', 'with dinner', 'supper', 'with supper'],
    night: ['night', 'bedtime', 'before bed', 'sleep', 'nighttime'],
    anytime: [],
  };

  function classifyTiming(timing?: string): Slot {
    if (!timing) return 'anytime';
    const lower = timing.toLowerCase();
    for (const slot of (['morning', 'afternoon', 'evening', 'night'] as Slot[])) {
      if (SLOT_KEYWORDS[slot].some((kw) => lower.includes(kw))) return slot;
    }
    return 'anytime';
  }

  const schedule: Record<Slot, Array<{ id: string; name: string; dosage?: string; timing?: string; type: string }>> = {
    morning: [],
    afternoon: [],
    evening: [],
    night: [],
    anytime: [],
  };

  for (const item of items) {
    const slot = classifyTiming(item.timing);
    schedule[slot].push({
      id: (item._id as Types.ObjectId).toString(),
      name: item.name,
      dosage: item.dosage,
      timing: item.timing,
      type: item.type,
    });
  }

  res.json({
    success: true,
    error: null,
    data: {
      schedule,
      totalActive: items.length,
    },
  });
});


// POST /cabinet/stack-builder — AI-recommended supplement stack from health goals
router.post('/stack-builder', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = new Types.ObjectId(req.userId);
    const scopedUserId = await resolveScopedUserId(userId, req.query.memberId as string | undefined);
    if (!scopedUserId) {
      res.status(404).json({ success: false, data: null, error: 'Family member not found' });
      return;
    }

    const [profile, cabinetItems] = await Promise.all([
      HealthProfile.findOne({ userId: scopedUserId }).lean(),
      CabinetItem.find({ userId: scopedUserId, active: true }).lean(),
    ]);

    const overrideGoals = req.body?.goals as string[] | undefined;
    const profileGoals = profile?.goals?.primary ?? [];
    const goalsToUse = overrideGoals && overrideGoals.length > 0 ? overrideGoals : profileGoals;

    const cabinetList = cabinetItems.map((i) => `${i.name} (${i.type}${i.dosage ? `, ${i.dosage}` : ''})`).join(', ') || 'None';

    const profileContext = [
      profile?.body?.age ? `Age: ${profile.body.age}` : null,
      profile?.body?.sex ? `Sex: ${profile.body.sex}` : null,
      profile?.body?.weight ? `Weight: ${profile.body.weight}kg` : null,
      profile?.exercise?.intensity ? `Exercise intensity: ${profile.exercise.intensity}` : null,
      profile?.diet?.dietType ? `Diet: ${profile.diet.dietType}` : null,
      profile?.diet?.allergies?.length ? `Allergies: ${profile.diet.allergies.join(', ')}` : null,
      profile?.lifestyle?.stressLevel ? `Stress level: ${profile.lifestyle.stressLevel}` : null,
      profile?.sleep?.quality ? `Sleep quality: ${profile.sleep.quality}` : null,
    ].filter(Boolean).join('\n') || 'Not provided';

    const prompt = `You are an evidence-based health advisor. Based on the user's profile and health goals, recommend a personalised supplement stack.

User profile:
${profileContext}

Health goals: ${goalsToUse.length > 0 ? goalsToUse.join(', ') : 'Not specified'}

Current active supplements: ${cabinetList}

Recommend the top 6-8 most relevant supplements for this user. For each, specify whether they already have it.

Return ONLY valid JSON (no markdown fences):
{
  "recommended": [
    {
      "name": string,
      "reason": string,
      "alreadyInCabinet": boolean,
      "priority": "essential" | "beneficial" | "optional",
      "suggestedDosage": string,
      "timing": string
    }
  ],
  "interactionWarnings": string[],
  "notesOnCurrentStack": string
}

Rules:
- Base recommendations on evidence-based research
- Mark alreadyInCabinet: true if the supplement name matches any in the current cabinet (case-insensitive)
- interactionWarnings: mention any notable interactions between recommended additions and the current stack
- notesOnCurrentStack: 1-2 sentence qualitative summary of the user's existing supplements
- This is general information, not personalised medical advice`;

    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);

    const usage = result.response.usageMetadata;
    console.log(
      `[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=stack-builder`
    );

    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    type RecommendedItem = {
      name: string;
      reason: string;
      alreadyInCabinet: boolean;
      priority: 'essential' | 'beneficial' | 'optional';
      suggestedDosage: string;
      timing: string;
    };

    let parsed: { recommended: RecommendedItem[]; interactionWarnings: string[]; notesOnCurrentStack: string };
    try {
      parsed = JSON.parse(cleaned) as typeof parsed;
    } catch {
      res.status(422).json({ success: false, data: null, error: 'Could not parse AI response' });
      return;
    }

    // Ensure alreadyInCabinet flags are accurate based on actual cabinet
    const cabinetNames = cabinetItems.map((i) => i.name.toLowerCase());
    parsed.recommended = parsed.recommended.map((r) => ({
      ...r,
      alreadyInCabinet: cabinetNames.some((n) => n === r.name.toLowerCase()),
    }));

    res.json({ success: true, data: parsed });
  } catch (err) {
    console.error('[POST /cabinet/stack-builder]', err);
    res.status(500).json({ success: false, data: null, error: 'Stack builder failed' });
  }
});

// GET /cabinet/seasonal-recommendations — AI seasonal supplement suggestions
router.get('/seasonal-recommendations', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = new Types.ObjectId(req.userId);
    const scopedUserId = await resolveScopedUserId(userId, req.query.memberId as string | undefined);
    if (!scopedUserId) {
      res.status(404).json({ success: false, data: null, error: 'Family member not found' });
      return;
    }

    const hemisphere = (req.query.hemisphere as string) === 'southern' ? 'southern' : 'northern';

    const [profile, cabinetItems] = await Promise.all([
      HealthProfile.findOne({ userId: scopedUserId }).lean(),
      CabinetItem.find({ userId: scopedUserId, active: true }).lean(),
    ]);

    const now = new Date();
    const month = now.getMonth() + 1; // 1-12

    function getSeason(m: number, hemi: string): string {
      const isNorthern = hemi === 'northern';
      if (m >= 3 && m <= 5) return isNorthern ? 'Spring' : 'Autumn';
      if (m >= 6 && m <= 8) return isNorthern ? 'Summer' : 'Winter';
      if (m >= 9 && m <= 11) return isNorthern ? 'Autumn' : 'Spring';
      return isNorthern ? 'Winter' : 'Summer';
    }

    const season = getSeason(month, hemisphere);
    const seasonLabel = `${season} (${hemisphere === 'northern' ? 'Northern' : 'Southern'} Hemisphere)`;

    const cabinetList = cabinetItems.map((i) => i.name).join(', ') || 'None';
    const goals = profile?.goals?.primary?.join(', ') || 'Not specified';

    const prompt = `You are a health advisor. Today is ${now.toISOString().slice(0, 10)}, currently ${seasonLabel}.

Based on the season and the user's context, recommend 4-6 supplements that are especially relevant right now.

User health goals: ${goals}
Current supplements: ${cabinetList}

Return ONLY valid JSON (no markdown fences):
{
  "season": "${seasonLabel}",
  "rationale": string,
  "recommendations": [
    {
      "name": string,
      "reason": string,
      "alreadyInCabinet": boolean,
      "priority": "high" | "medium" | "low"
    }
  ],
  "currentCabinetNotes": string
}

Rules:
- rationale: 1-2 sentences on why this season matters for supplementation
- Mark alreadyInCabinet: true if the name matches a supplement in the current cabinet (case-insensitive)
- currentCabinetNotes: 1-2 sentences on how their current stack aligns with seasonal needs
- Provide evidence-based, practical recommendations
- This is general information, not personalised medical advice`;

    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);

    const usage = result.response.usageMetadata;
    console.log(
      `[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=seasonal-recommendations`
    );

    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    type SeasonalRec = {
      name: string;
      reason: string;
      alreadyInCabinet: boolean;
      priority: 'high' | 'medium' | 'low';
    };

    let parsed: { season: string; rationale: string; recommendations: SeasonalRec[]; currentCabinetNotes: string };
    try {
      parsed = JSON.parse(cleaned) as typeof parsed;
    } catch {
      res.status(422).json({ success: false, data: null, error: 'Could not parse AI response' });
      return;
    }

    // Correct alreadyInCabinet based on actual cabinet
    const cabinetNames = cabinetItems.map((i) => i.name.toLowerCase());
    parsed.recommendations = parsed.recommendations.map((r) => ({
      ...r,
      alreadyInCabinet: cabinetNames.some((n) => n === r.name.toLowerCase()),
    }));

    res.json({ success: true, data: parsed });
  } catch (err) {
    console.error('[GET /cabinet/seasonal-recommendations]', err);
    res.status(500).json({ success: false, data: null, error: 'Seasonal recommendations failed' });
  }
});

// GET /cabinet/cycle-alerts — AI-recommended cycling alerts for long-running supplements
router.get('/cycle-alerts', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.userId;
    if (!userId) { res.status(401).json({ success: false, data: null, error: 'Unauthorized' }); return; }

    const items = await CabinetItem.find({ userId, active: true }).lean();
    if (items.length === 0) {
      res.json({ success: true, data: { alerts: [] } });
      return;
    }

    const now = Date.now();
    const supplementList = items.map((item) => {
      const daysTaken = Math.floor((now - new Date(item.createdAt as Date).getTime()) / 86400000);
      return { id: String(item._id), name: item.name, type: item.type, daysTaken };
    });

    const prompt = `You are an evidence-based health advisor reviewing a user's supplement and medication history.
The user has been taking the following for the indicated number of days:

${supplementList.map((s) => `- ${s.name} (${s.type}): ${s.daysTaken} days`).join('\n')}

Identify ONLY the items where cycling off is genuinely recommended based on established evidence (e.g. tolerance build-up, safety limits, typical cycle protocols). Ignore items with no known cycling concerns.

Return ONLY valid JSON (no markdown fences):
{
  "alerts": [
    {
      "id": "<same id as input>",
      "name": "<supplement name>",
      "daysTaken": <number>,
      "recommendation": "<concise action, e.g. 'Consider a 1–2 week break'>",
      "reason": "<1–2 sentence evidence-based rationale>"
    }
  ]
}

If no items need cycling attention, return { "alerts": [] }.
This is general information, not personalised medical advice.`;

    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);
    const usage = result.response.usageMetadata;
    console.log(
      `[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=cycle-alerts`
    );

    let raw = result.response.text().trim();
    if (raw.startsWith('```')) raw = raw.replace(/^```[a-z]*\n?/, '').replace(/\n?```$/, '').trim();

    const parsed = JSON.parse(raw) as { alerts: Array<{ id: string; name: string; daysTaken: number; recommendation: string; reason: string }> };

    res.json({ success: true, data: parsed });
  } catch (err) {
    console.error('[GET /cabinet/cycle-alerts]', err);
    res.status(500).json({ success: false, data: null, error: 'Cycle alerts failed' });
  }
});

// POST /cabinet/doctor-questions — AI-suggested questions to ask a doctor
router.post('/doctor-questions', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.userId;
    if (!userId) { res.status(401).json({ success: false, data: null, error: 'Unauthorized' }); return; }

    const userObjectId = new Types.ObjectId(userId);

    const [profile, cabinetItems] = await Promise.all([
      HealthProfile.findOne({ userId: userObjectId }).lean(),
      CabinetItem.find({ userId: userObjectId, active: true }).lean(),
    ]);

    const supplementList = cabinetItems.length > 0
      ? cabinetItems.map((i) => {
          const parts = [i.name];
          if (i.dosage) parts.push(`dosage: ${i.dosage}`);
          if (i.frequency) parts.push(`frequency: ${i.frequency}`);
          return `- ${parts.join(', ')}`;
        }).join('\n')
      : 'No active supplements or medications.';

    const goals = profile?.goals?.primary?.join(', ') || 'Not specified';
    const allergies = profile?.diet?.allergies?.join(', ') || 'None reported';
    const conditions = profile?.diet?.intolerances?.join(', ') || 'None reported';

    const prompt = `You are an evidence-based health advisor helping a user prepare for a doctor visit.

The user is currently taking the following supplements and medications:
${supplementList}

Health goals: ${goals}
Allergies: ${allergies}
Known conditions / intolerances: ${conditions}

Based on this information, generate 3–5 specific, evidence-based questions the user should ask their doctor. Focus on:
- Potential interactions between their supplements/medications
- Whether dosages are appropriate for their goals
- Safety concerns based on known conditions or allergies
- Evidence gaps or areas where medical guidance is especially important

Return ONLY valid JSON (no markdown fences):
{
  "questions": [
    "<question 1>",
    "<question 2>",
    "<question 3>"
  ]
}

This is general health information, not personalised medical advice.`;

    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);
    const usage = result.response.usageMetadata;
    console.log(
      `[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=doctor-questions`
    );

    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    let parsed: { questions: string[] };
    try {
      parsed = JSON.parse(cleaned) as { questions: string[] };
    } catch {
      res.status(422).json({ success: false, data: null, error: 'Could not parse AI response' });
      return;
    }

    res.json({ success: true, data: { questions: parsed.questions } });
  } catch (err) {
    console.error('[POST /cabinet/doctor-questions]', err);
    res.status(500).json({ success: false, data: null, error: 'Doctor questions failed' });
  }
});

// ─── GET /cabinet/evidence-scores ────────────────────────────────────────────

router.get('/evidence-scores', async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId as string;

  // Check MongoDB cache
  const cached = await getCached<EvidenceScore[]>(EVIDENCE_CACHE_TYPE, userId);
  if (cached) {
    res.json({ success: true, data: { scores: cached }, error: null });
    return;
  }

  try {
    const userObjectId = new Types.ObjectId(userId);
    const items = await CabinetItem.find({ userId: userObjectId, active: true }).lean();

    if (items.length === 0) {
      res.json({ success: true, data: { scores: [] }, error: null });
      return;
    }

    const itemList = items.map((i) => ({ name: i.name, type: i.type }));
    const prompt = `For each supplement/medication listed below, assign an evidence level (A/B/C/D) based on the strength of published human clinical research supporting its claimed benefits. Use these definitions:
A = Strong evidence from multiple RCTs or systematic reviews
B = Moderate evidence from some RCTs or observational studies
C = Limited or mixed evidence — some studies but results are inconsistent
D = Little to no human evidence — primarily anecdotal or preclinical

Items:
${JSON.stringify(itemList)}

Return ONLY valid JSON array (no markdown, no extra text):
[{"name": "...", "level": "A", "rationale": "One sentence explaining why."}]

If you don't recognise an item, assign D and say so in the rationale.`;

    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);
    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    let parsed: EvidenceScore[];
    try {
      parsed = JSON.parse(cleaned) as EvidenceScore[];
      parsed = parsed
        .filter((s) => s.name && ['A', 'B', 'C', 'D'].includes(s.level))
        .map((s) => ({ name: s.name, level: s.level, rationale: s.rationale ?? '' }));
    } catch {
      res.status(422).json({ success: false, data: null, error: 'Could not parse evidence scores from AI' });
      return;
    }

    await setCached(EVIDENCE_CACHE_TYPE, userId, parsed);
    res.json({ success: true, data: { scores: parsed }, error: null });
  } catch (err) {
    console.error('[GET /cabinet/evidence-scores]', err);
    res.status(500).json({ success: false, data: null, error: 'Failed to fetch evidence scores' });
  }
});

// ─── GET /cabinet/redundancies ───────────────────────────────────────────────

router.get('/redundancies', async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId as string;

  // Return cached result if fresh
  const cached = redundancyCache.get(userId);
  if (cached && Date.now() < cached.expiresAt) {
    res.json({ success: true, data: { redundancies: cached.redundancies }, error: null });
    return;
  }

  try {
    const items = await CabinetItem.find({ userId: new Types.ObjectId(userId), active: true }).lean();

    if (items.length < 2) {
      res.json({ success: true, data: { redundancies: [] }, error: null });
      return;
    }

    const itemList = items.map((i) => ({
      name: i.name,
      type: i.type,
      dosage: i.dosage ?? null,
    }));

    const prompt = `You are a supplement safety expert. The user has the following active supplements/medications in their cabinet:

${JSON.stringify(itemList, null, 2)}

Identify any groups of items where the user is likely getting duplicate or excessive intake of the same nutrient. For each group you find, explain the overlap and what risk it poses.

IMPORTANT RULES:
- Only flag genuine overlaps you are highly confident about
- Do not speculate about vague possible overlaps
- If you see no clear redundancies, return an empty array

Return ONLY valid JSON (no markdown):
{
  "redundancies": [
    {
      "items": ["item name 1", "item name 2"],
      "nutrient": "nutrient name",
      "risk": "low|moderate|high",
      "explanation": "one to two sentences explaining the overlap",
      "recommendation": "one sentence on what to do"
    }
  ]
}`;

    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);
    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    let redundancies: RedundancyEntry[];
    try {
      const parsed = JSON.parse(cleaned) as { redundancies?: RedundancyEntry[] };
      redundancies = (parsed.redundancies ?? []).filter(
        (r) =>
          Array.isArray(r.items) &&
          r.items.length >= 2 &&
          typeof r.nutrient === 'string' &&
          ['low', 'moderate', 'high'].includes(r.risk) &&
          typeof r.explanation === 'string' &&
          typeof r.recommendation === 'string'
      );
    } catch {
      redundancies = [];
    }

    redundancyCache.set(userId, { redundancies, expiresAt: Date.now() + REDUNDANCY_TTL_MS });
    res.json({ success: true, data: { redundancies }, error: null });
  } catch (err) {
    console.error('[GET /cabinet/redundancies]', err);
    res.status(500).json({ success: false, data: null, error: 'Failed to analyse redundancies' });
  }
});


// POST /cabinet/first-insight — AI welcome insight for a new user's first supplement
router.post('/first-insight', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.userId;
    if (!userId) { res.status(401).json({ success: false, data: null, error: 'Unauthorized' }); return; }

    const { supplementName, userGoals } = req.body as { supplementName?: unknown; userGoals?: unknown };
    if (!supplementName || typeof supplementName !== 'string' || !supplementName.trim()) {
      res.status(400).json({ success: false, data: null, error: 'supplementName is required' });
      return;
    }

    const goalsText = Array.isArray(userGoals) && userGoals.length > 0
      ? `User goals: ${(userGoals as string[]).join(', ')}.`
      : '';

    const prompt = `You are a concise supplement advisor. ${goalsText}
Give a first-time user a brief, friendly insight about "${supplementName.trim()}".
Reply ONLY with valid JSON (no markdown fences):
{"uses":"<1-2 sentences on what it is commonly used for>","timing":"<1 sentence on best time to take it>","notes":"<1 sentence — most important practical note, e.g. take with food, avoid with caffeine>"}
Keep each value under 90 characters.`;

    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);
    const text = result.response.text().trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    let data: { uses: string; timing: string; notes: string };
    try {
      const parsed = JSON.parse(cleaned) as { uses?: string; timing?: string; notes?: string };
      if (!parsed.uses || !parsed.timing || !parsed.notes) throw new Error('incomplete');
      data = { uses: parsed.uses, timing: parsed.timing, notes: parsed.notes };
    } catch {
      data = { uses: supplementName.trim(), timing: '', notes: '' };
    }

    const usage = result.response.usageMetadata;
    console.log(`[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=first-insight`);

    res.json({ success: true, data, error: null });
  } catch (err) {
    console.error('[POST /cabinet/first-insight]', err);
    res.status(500).json({ success: false, data: null, error: 'Failed to generate insight' });
  }
});


// ─── GET /cabinet/:id/research — deep-dive research panel ───────────────────

const DEEP_RESEARCH_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

router.get('/:id/research', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.userId;
    if (!userId) { res.status(401).json({ success: false, data: null, error: 'Unauthorized' }); return; }

    const itemId = String(req.params.id);
    if (!Types.ObjectId.isValid(itemId)) { res.status(400).json({ success: false, data: null, error: 'Invalid item id' }); return; }

    const userObjectId = new Types.ObjectId(userId);
    const forceRefresh = req.query.refresh === 'true';
    const cacheType = `deep-research:${itemId}`;

    const cached = await InsightCache.findOne({ userId: userObjectId, type: cacheType }).lean();
    const now = Date.now();
    const isFresh = cached && (now - cached.generatedAt.getTime()) < DEEP_RESEARCH_TTL_MS;

    if (isFresh && !forceRefresh) {
      let data: unknown;
      try { data = JSON.parse(cached.content); } catch { data = null; }
      res.json({ success: true, data: { research: data, generatedAt: cached.generatedAt.toISOString(), fromCache: true }, error: null });
      return;
    }

    if (forceRefresh && cached && isFresh) {
      const ageMs = now - cached.generatedAt.getTime();
      let data: unknown;
      try { data = JSON.parse(cached.content); } catch { data = null; }
      res.status(429).json({
        success: false,
        data: { research: data, generatedAt: cached.generatedAt.toISOString(), retryAfterMs: DEEP_RESEARCH_TTL_MS - ageMs },
        error: 'Research can only be refreshed once every 7 days per item',
      });
      return;
    }

    const [item, profile] = await Promise.all([
      CabinetItem.findOne({ _id: new Types.ObjectId(itemId), userId: userObjectId }).lean(),
      HealthProfile.findOne({ userId: userObjectId }).lean(),
    ]);

    if (!item) { res.status(404).json({ success: false, data: null, error: 'Item not found' }); return; }

    const goals = Array.isArray(profile?.goals?.primary) && profile.goals.primary.length > 0
      ? profile.goals.primary.join(', ')
      : 'general health and wellness';
    const currentDosage = item.dosage || 'not specified';

    const GRADE_MAP: Record<string, string> = {
      A: 'Grade A — strong evidence from multiple randomised controlled trials or systematic reviews',
      B: 'Grade B — moderate evidence from some RCTs or well-designed observational studies',
      C: 'Grade C — limited or mixed evidence; results are inconsistent across studies',
      D: 'Grade D — little to no human evidence; primarily anecdotal or preclinical research',
    };

    const prompt = `You are a research-based health advisor. Provide a detailed evidence summary for the following supplement.

Supplement: ${item.name}
Type: ${item.type}
User current dosage: ${currentDosage}
User health goals: ${goals}

Return ONLY valid JSON (no markdown fences):
{
  "grade": "A|B|C|D",
  "gradeExplanation": "<one sentence explaining why this grade — cite study type e.g. RCT, meta-analysis>",
  "findings": ["<finding 1 related to user goals>", "<finding 2>", "<finding 3>"],
  "dosageRange": "<evidence-supported dosage range e.g. 300–600mg daily>",
  "dosageComparison": "<one sentence comparing user dose to evidence range — or null if user dose not specified>",
  "citations": ["<url 1>", "<url 2>"]
}

Rules:
- Keep each finding to 1 sentence, make it specific and data-driven
- Citations must be real examine.com or pubmed.ncbi.nlm.nih.gov URLs
- If you are not confident about a citation URL, omit it rather than fabricate it
- This is informational only, not personalised medical advice`;

    const model = getGenAI().getGenerativeModel({ model: MODELS.CHAT });
    const result = await model.generateContent(prompt);
    const text = result.response.text().trim();
    const cleaned = text.replace(/^[\`]{0,3}(?:json)?\s*/i, '').replace(/\s*[\`]{0,3}$/, '').trim();

    let research: {
      grade: string;
      gradeExplanation: string;
      findings: string[];
      dosageRange: string;
      dosageComparison: string | null;
      citations: string[];
    };

    try {
      const parsed = JSON.parse(cleaned) as typeof research;
      research = {
        grade: ['A','B','C','D'].includes(parsed.grade) ? parsed.grade : 'C',
        gradeExplanation: parsed.gradeExplanation || GRADE_MAP[parsed.grade] || '',
        findings: Array.isArray(parsed.findings) ? parsed.findings.slice(0, 3) : [],
        dosageRange: parsed.dosageRange || '',
        dosageComparison: parsed.dosageComparison || null,
        citations: Array.isArray(parsed.citations) ? parsed.citations.filter((u: unknown) => typeof u === 'string').slice(0, 2) : [],
      };
    } catch {
      research = { grade: 'C', gradeExplanation: GRADE_MAP['C'], findings: [], dosageRange: '', dosageComparison: null, citations: [] };
    }

    const generatedAt = new Date();
    await InsightCache.findOneAndUpdate(
      { userId: userObjectId, type: cacheType },
      { content: JSON.stringify(research), generatedAt },
      { upsert: true, new: true }
    );

    const usage = result.response.usageMetadata;
    console.log(`[AI] model=${MODELS.CHAT} input_tokens=${usage?.promptTokenCount} output_tokens=${usage?.candidatesTokenCount} task=deep-research item=${item.name}`);

    res.json({ success: true, data: { research, generatedAt: generatedAt.toISOString(), fromCache: false }, error: null });
  } catch (err) {
    console.error('[GET /cabinet/:id/research]', err);
    res.status(500).json({ success: false, data: null, error: 'Failed to generate research' });
  }
});

// ─── Image proxy (no auth required — used as <img src>) ─────────────────────
export const imageProxyRouter = Router();

imageProxyRouter.get('/image-proxy', async (req: Request, res: Response): Promise<void> => {
  const url = req.query.url;
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    res.status(400).json({ success: false, error: 'url query param required (https only)' });
    return;
  }

  try {
    // Unauthenticated endpoint → strict guard: public hosts only, raster images only, 5 MB max.
    const upstream = await safeFetch(url, {
      timeoutMs: 8000,
      maxBytes: 5 * 1024 * 1024,
      onLimit: 'error',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Referer': new URL(url).origin + '/',
      },
    });

    if (!upstream.ok) {
      res.status(upstream.status === 404 ? 404 : 502).end();
      return;
    }

    const ct = resolveServableImageType(upstream.headers['content-type'], upstream.body);
    if (!ct) {
      res.status(415).end();
      return;
    }
    res.setHeader('Content-Type', ct);
    res.setHeader('Content-Length', upstream.body.length);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.end(upstream.body);
  } catch (err) {
    if (err instanceof UnsafeUrlError) {
      res.status(400).json({ success: false, error: 'That image address is not allowed' });
      return;
    }
    res.status(502).end();
  }
});

export default router;
