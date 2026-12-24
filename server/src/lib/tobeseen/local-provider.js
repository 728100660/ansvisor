import { randomUUID as id } from 'node:crypto';
import { CollectionError } from './collection-error.js';
import {
  buildDailySupplierPayload,
  decodeDailyAnswer,
  verifyCallbackSignature,
} from './daily-task.js';

const nowIso = () => new Date().toISOString();

export class LocalToBeSeenProvider {
  constructor({ clock = () => Date.now(), budget = Infinity } = {}) {
    this.clock = clock;
    this.budget = budget;
    this.tasks = new Map();
    this.events = [];
    this.calls = [];
    this.reserved = 0;
    this.instructions = new Map();
    this.retries = new Map();
  }

  buildTask(intent) {
    return buildDailySupplierPayload(intent);
  }

  decodeCallback(payload) {
    return {
      ...payload,
      eventId: payload?.eventId ?? payload?.resultId,
      taskId: payload?.taskId ?? payload?.result?.taskId,
    };
  }

  normalizeEvent(event) {
    const legacy = { MONITOR_RESULT: 'succeeded', MONITOR_EXCEPTION: 'failed' };
    const status = String(event.status ?? 'processing').toUpperCase();
    return { ...event, status: legacy[status] ?? status.toLowerCase() };
  }
  verifyCallback(input) {
    return verifyCallbackSignature(input);
  }
  callbackHeaders(headers) {
    return {
      timestamp: headers['x-geo-timestamp'],
      signature: headers['x-geo-signature'],
      headerEventId: headers['x-geo-event-id'],
    };
  }
  decodeAnswer(result, platform) {
    return decodeDailyAnswer(result, platform);
  }

  reserve(count) {
    const amount = Math.max(0, Number(count) || 0);
    if (this.calls.length + this.reserved + amount > this.budget) return false;
    this.reserved += amount;
    return true;
  }

  release(count = 1) {
    this.reserved = Math.max(0, this.reserved - Math.max(0, Number(count) || 0));
  }

  async createTask(payload) {
    const frozen = JSON.stringify(payload);
    const existing = this.instructions.get(payload.instructionId);
    if (existing) {
      if (existing.frozen !== frozen) {
        const error = new Error('instructionId already belongs to a different payload');
        error.code = 'INSTRUCTION_CONFLICT';
        throw error;
      }
      return { ...existing.accepted, replayed: true };
    }
    if (this.calls.length >= this.budget) {
      const error = new Error('supplier budget exhausted');
      error.code = 'BUDGET_EXHAUSTED';
      throw error;
    }
    this.calls.push({ operation: 'create', payload: JSON.parse(JSON.stringify(payload)) });
    const taskId = id();
    this.tasks.set(taskId, {
      taskId,
      instructionId: payload.instructionId,
      payload,
      retryCount: 0,
    });
    const accepted = {
      taskId,
      version: 1,
      activeVersion: 1,
      nextRunAt: payload.sentAt,
      requestId: id(),
    };
    this.instructions.set(payload.instructionId, { frozen, accepted });
    return accepted;
  }

  async retryEvent(eventId) {
    if (this.calls.length >= this.budget) {
      const error = new Error('supplier budget exhausted');
      error.code = 'BUDGET_EXHAUSTED';
      throw error;
    }
    const prior = this.retries.get(eventId);
    if (prior) return prior;
    this.calls.push({ operation: 'retry', eventId });
    const event = this.events.find((item) => item.eventId === eventId);
    if (!event) throw new CollectionError('event not found', 404);
    event.status = 'PROCESSING';
    event.retryCount = (event.retryCount ?? 0) + 1;
    const result = { eventId, retryAttempt: event.retryCount };
    this.retries.set(eventId, result);
    return result;
  }

  emitResult(
    taskId,
    result,
    { eventId = id(), status = 'MONITOR_RESULT', returnedAt = nowIso() } = {},
  ) {
    const task = this.tasks.get(taskId);
    if (!task) throw new CollectionError('task not found', 404);
    const event = {
      eventId,
      taskId,
      instructionId: task.instructionId,
      status,
      returnedAt,
      result,
      retryCount: 0,
    };
    this.events.push(event);
    return event;
  }

  async changes(cursor = 0) {
    const start = Number(cursor) || 0;
    const events = this.events.slice(start);
    return { events, nextCursor: this.events.length, hasMore: false };
  }
}
