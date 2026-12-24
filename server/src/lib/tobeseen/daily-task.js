import crypto from 'node:crypto';
import { CollectionError } from './collection-error.js';

export const TOBESEEN_PLATFORMS = Object.freeze([
  { id: 'doubao-web', supplier: 'DOUBAO' },
  { id: 'deepseek-web', supplier: 'DEEPSEEK' },
  { id: 'kimi-web', supplier: 'KIMI' },
  { id: 'qianwen-web', supplier: 'QWEN' },
  { id: 'yuanbao-web', supplier: 'YUANBAO' },
  { id: 'wenxin-web', supplier: 'BAIDU' },
]);
export const TOBESEEN_PLATFORM_MAP = Object.freeze(
  Object.fromEntries(TOBESEEN_PLATFORMS.map(({ id, supplier }) => [id, supplier])),
);

const PLATFORM_IDS = new Set(TOBESEEN_PLATFORMS.map((p) => p.id));
const platformById = new Map(TOBESEEN_PLATFORMS.map((p) => [p.id, p]));

const shanghaiSentAt = (timestamp) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(
    parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}:${values.second}+08:00`;
};

export function buildDailySupplierPayload({
  instructionId,
  question,
  platform,
  region,
  submittedAt = Date.now(),
  sentAt = shanghaiSentAt(submittedAt),
  callbackUrl,
  userId = 'ansvisor-local',
  planDate = sentAt.slice(0, 10),
}) {
  if (!PLATFORM_IDS.has(platform))
    throw new CollectionError(`unsupported ToBeSeen platform: ${platform}`);
  const payload = {
    userId,
    instructionId,
    sentAt,
    models: [{ name: platformById.get(platform).supplier, channel: 'WEB', mode: 'FAST' }],
    strategy: { method: 'RPA', cycle: 'DAILY', startDate: planDate, endDate: planDate },
    analysisEnabled: false,
    topics: [{ name: 'Ansvisor', questions: [question] }],
  };
  if (region) payload.strategy.region = [region];
  if (callbackUrl) payload.callbackUrl = callbackUrl;
  return payload;
}

export function extractConversation(result) {
  const source = result?.result ?? result ?? {};
  const conversation = source.conversation ?? source.answer?.conversation ?? {};
  const content = typeof conversation.content === 'string' && conversation.content.trim();
  const answer = typeof conversation.answer === 'string' && conversation.answer.trim();
  const text = content || answer || null;
  return { text, field: content ? 'conversation.content' : answer ? 'conversation.answer' : null };
}

export function extractEvidence(result) {
  const source = result?.result ?? result ?? {};
  const references =
    source.conversation?.references ??
    source.references ??
    source.citations ??
    source.evidence ??
    [];
  return Array.isArray(references) ? references : [];
}

export function decodeDailyAnswer(result, platform) {
  return {
    ...extractConversation(result),
    citations: extractEvidence(result),
    sourceMetadata: {
      supplierPlatform: TOBESEEN_PLATFORM_MAP[platform],
      channel: 'WEB',
      mode: 'FAST',
      executor: 'RPA',
      method: 'RPA',
    },
  };
}

export function verifyCallbackSignature({
  rawBody,
  timestamp,
  signature,
  secret,
  now = Date.now(),
  toleranceMs = 5 * 60_000,
}) {
  if (!secret || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts * 1000) > toleranceMs) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody));
  const expected = crypto
    .createHmac('sha256', secret)
    .update(String(timestamp))
    .update('.')
    .update(body)
    .digest('hex');
  const provided = String(signature).replace(/^sha256=/u, '');
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
