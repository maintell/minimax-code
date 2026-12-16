import { describe, expect, it } from 'vitest';
import { missingTurnToolMessage } from './turn-runner-support.js';

describe('missing tool message', () => {
  it('keeps the run_code explanation when PTC is off for the turn', () => {
    expect(missingTurnToolMessage('run_code', undefined, ['mcp_invoke'])).toBe(
      'run_code is disabled for this turn. Use the current native tool catalog.',
    );
  });

  it('names the declared tool when the model swaps its underscores', () => {
    // MCP tool names are mcp__<server>__<tool>, the dispatcher is mcp_invoke.
    expect(missingTurnToolMessage('mcp__invoke', [], ['tool_search', 'mcp_invoke'])).toBe(
      'Tool mcp__invoke not found. Did you mean mcp_invoke?',
    );
  });

  it('names the declared tool for a one-character typo', () => {
    expect(missingTurnToolMessage('mcp_invok', [], ['tool_search', 'mcp_invoke'])).toBe(
      'Tool mcp_invok not found. Did you mean mcp_invoke?',
    );
  });

  it('stays silent when nothing close is declared', () => {
    expect(
      missingTurnToolMessage('totally_unknown', [], ['read', 'write', 'mcp_invoke']),
    ).toBeUndefined();
  });

  it('stays silent when several declared tools match equally well', () => {
    expect(missingTurnToolMessage('a_b', [], ['a__b', 'a___b'])).toBeUndefined();
  });
});