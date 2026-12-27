import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GOOD_BODY,
  FALLBACK_TZIF,
  RING_BYTES,
  type Diagnostic,
  type LspMessage,
} from './wasm64-lsp-protocol.ts';

describe('wasm64-lsp-protocol', () => {
  describe('FALLBACK_TZIF', () => {
    it('is a 121-byte Uint8Array with TZif2 v1 and v2 magic headers', () => {
      expect(FALLBACK_TZIF).toBeInstanceOf(Uint8Array);
      expect(FALLBACK_TZIF.byteLength).toBe(121);

      const ascii = new TextDecoder('ascii').decode(FALLBACK_TZIF);
      expect(ascii.startsWith('TZif2')).toBe(true);
      expect(ascii.indexOf('TZif2', 5)).toBe(57);
    });

    it('encodes UTC zone abbreviation and trailing POSIX UTC0 footer', () => {
      const ascii = new TextDecoder('ascii').decode(FALLBACK_TZIF);
      expect(ascii.includes('UTC\0')).toBe(true);
      expect(ascii.endsWith('\nUTC0\n')).toBe(true);
    });
  });

  describe('RING_BYTES', () => {
    it('matches the 8 MiB + 8 KiB shared ring buffer layout', () => {
      expect(RING_BYTES).toBe(8 * 1024 * 1024 + 8192);
      expect(Number.isSafeInteger(RING_BYTES)).toBe(true);
      expect(RING_BYTES % 4096).toBe(0);
    });
  });

  describe('DEFAULT_GOOD_BODY', () => {
    it('provides a newline-terminated minimal valid Lean proof snippet', () => {
      expect(DEFAULT_GOOD_BODY).toBe('example : 1 + 1 = 2 := rfl\n');
      expect(DEFAULT_GOOD_BODY.endsWith('\n')).toBe(true);
      expect(DEFAULT_GOOD_BODY).toContain('rfl');
    });
  });

  describe('Diagnostic and LspMessage shapes', () => {
    it('accepts valid diagnostic and JSON-RPC LSP message structures', () => {
      const diagnostic: Diagnostic = {
        range: { start: { line: 0, character: 10 } },
        severity: 1,
        message: 'type mismatch',
      };
      const message: LspMessage = {
        jsonrpc: '2.0',
        id: 1,
        method: 'textDocument/publishDiagnostics',
        params: { diagnostics: [diagnostic] },
        result: {
          capabilities: { textDocumentSync: 1 },
          serverInfo: { name: 'lean4-wasm64' },
        },
      };

      expect(diagnostic.range?.start?.line).toBe(0);
      expect(message.jsonrpc).toBe('2.0');
      expect(message.result?.serverInfo?.name).toBe('lean4-wasm64');
    });
  });
});
