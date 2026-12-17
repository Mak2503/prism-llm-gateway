import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Identity } from './auth.js';
import { ApiError } from './errors.js';
import { validOutput, type EventKind } from './events.js';
import { selectModel } from './models.js';

type Message = { role: 'system' | 'user' | 'assistant'; content: string };
type Generation = {
  messages: Message[];
  model?: string;
  required_capabilities?: string[];
  max_output_tokens?: number;
  temperature?: number;
};

export type PreparedGeneration = Generation & { model: string; max_output_tokens: number };

function invalid(message: string): never {
  throw new ApiError(400, 'invalid_request', message);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateGeneration(input: unknown): Generation {
  if (!record(input)) invalid('Expected a generation object.');
  const { messages, model, required_capabilities, max_output_tokens, temperature } = input;
  if (['tools', 'files', 'images', 'audio', 'response_format'].some((field) => Object.hasOwn(input, field))) {
    throw new ApiError(422, 'unsupported_capability', 'The requested mode is unavailable.');
  }
  if (Object.keys(input).some((key) => !['messages', 'model', 'required_capabilities', 'max_output_tokens', 'temperature'].includes(key))) {
    invalid('The request contains an unknown field.');
  }
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 32) {
    invalid('Provide between 1 and 32 messages.');
  }
  const normalized = messages.map((message: unknown): Message => {
    if (!record(message) || Object.keys(message).length !== 2) invalid('Each message needs a role and text content.');
    const { role, content } = message;
    if (role !== 'system' && role !== 'user' && role !== 'assistant') invalid('Invalid message role.');
    if (typeof content !== 'string' || !content.length || !validOutput(content)) invalid('Messages need nonempty, valid text content.');
    return { role, content };
  });
  if (!normalized.some(({ role }) => role === 'user')) invalid('Provide at least one user message.');
  if (model !== undefined && (typeof model !== 'string' || !model.length)) invalid('Invalid model ID.');
  if (required_capabilities !== undefined && (!Array.isArray(required_capabilities) ||
      !required_capabilities.every((value: unknown) => typeof value === 'string') ||
      new Set(required_capabilities).size !== required_capabilities.length)) invalid('Invalid capability list.');
  if (max_output_tokens !== undefined && (typeof max_output_tokens !== 'number' ||
      !Number.isInteger(max_output_tokens) || max_output_tokens < 1 || max_output_tokens > 2048)) {
    invalid('max_output_tokens must be an integer between 1 and 2048.');
  }
  if (temperature !== undefined && (typeof temperature !== 'number' || temperature < 0 || temperature > 1)) {
    invalid('temperature must be between 0 and 1.');
  }
  return { messages: normalized, model, required_capabilities: required_capabilities?.slice().sort(), max_output_tokens, temperature };
}

export function prepareGeneration(generation: Generation, live: boolean) {
  const route = selectModel(generation.model, live);
  if (!route) {
    throw new ApiError(422, 'unknown_model', 'The requested model is unavailable.');
  }
  if ((generation.temperature !== undefined && !route.supportsTemperature) || generation.required_capabilities?.some(
    (capability) => !route.capabilities.includes(capability),
  )) {
    throw new ApiError(422, 'unsupported_capability', 'The requested capability is unavailable.');
  }

  const maxOutput = generation.max_output_tokens ?? 512;
  const inputTokens = generation.messages.reduce((total, message) => total + Buffer.byteLength(message.content) + 8, 4);
  if (inputTokens + maxOutput > route.contextTokens) {
    throw new ApiError(422, 'context_limit', 'The request exceeds the model context limit.');
  }
  const snapshot = { ...generation, model: route.model, max_output_tokens: maxOutput };
  return { route, inputTokens, reservedTokens: inputTokens + maxOutput, snapshot };
}

export function requestProtection() {
  const keyFile = process.env.PRISM_DATA_KEY_FILE;
  const configuredKey = keyFile ? readFileSync(keyFile, 'utf8').trimEnd() : process.env.PRISM_DATA_KEY;
  if (!configuredKey || !/^[a-f0-9]{64}$/i.test(configuredKey)) {
    throw new Error('Supply a 64-character hex key through PRISM_DATA_KEY_FILE or PRISM_DATA_KEY.');
  }
  const key = Buffer.from(configuredKey, 'hex');
  const fingerprintKey = createHmac('sha256', key).update('prism-fingerprint-v1').digest();
  const outputKey = createHmac('sha256', key).update('prism-output-v1').digest();

  function encrypt(context: string, payload: unknown, encryptionKey = key) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, nonce);
    cipher.setAAD(Buffer.from(context));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
  }

  function decrypt(context: string, snapshot: Buffer, encryptionKey = key) {
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey, snapshot.subarray(0, 12));
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(snapshot.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(snapshot.subarray(28)), decipher.final()]).toString('utf8'));
  }

  return {
    fingerprint(owner: Identity, generation: Generation) {
      return createHmac('sha256', fingerprintKey)
        .update(JSON.stringify([owner.tenant_id, owner.principal_id, generation])).digest();
    },
    encrypt(operationId: string, snapshot: PreparedGeneration) {
      return encrypt(operationId, snapshot);
    },
    decrypt(operationId: string, snapshot: Buffer): PreparedGeneration {
      return decrypt(operationId, snapshot);
    },
    encryptEmbedding(fingerprint: Buffer, embedding: number[]) {
      return encrypt(`routing:${fingerprint.toString('hex')}`, embedding);
    },
    decryptEmbedding(fingerprint: Buffer, snapshot: Buffer): number[] {
      return decrypt(`routing:${fingerprint.toString('hex')}`, snapshot);
    },
    encryptResult(operationId: string, content: string) {
      return encrypt(`result:${operationId}`, content, outputKey);
    },
    decryptResult(operationId: string, ciphertext: Buffer): string {
      return decrypt(`result:${operationId}`, ciphertext, outputKey);
    },
    encryptEvent(operationId: string, sequence: number, kind: EventKind, payload: object) {
      return encrypt(`event:${operationId}:${sequence}:${kind}`, payload, outputKey);
    },
    decryptEvent(operationId: string, sequence: number, kind: EventKind, ciphertext: Buffer): object {
      return decrypt(`event:${operationId}:${sequence}:${kind}`, ciphertext, outputKey);
    },
  };
}
