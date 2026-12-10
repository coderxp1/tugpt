// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n/provider';
import { AgentMenu } from './AgentMenu';
import { ModelMenu } from './ModelMenu';
import type { PublicModel } from './types';

/**
 * Paul's 2026-12-09 Workspace review: "TuGPT Assistant" appeared in several
 * places around the composer, and the model selector duplicated the agent
 * selector. These tests pin the distinction: the agent menu names the AGENT,
 * the model menu names the MODEL — with the customer-safe data the chat
 * actually has (CONF-1 keeps provider/upstream names server-side).
 */

/** The shape the presentation boundary produces for the single private route today. */
const untiered: PublicModel = { key: 'assistant', capabilityId: 'assistant', label: 'TuGPT Assistant', description: '', private: false, toolCalling: true };
const tiered: PublicModel = { key: 'hosted-1a2b3c4d', capabilityId: 'hosted-1a2b3c4d', label: 'Standard', description: '', private: false, toolCalling: true, experience: 'standard' };

function renderPair(models: PublicModel[], value: string) {
  return render(
    <I18nProvider locale="en">
      <AgentMenu disabled={false} />
      <ModelMenu models={models} value={value} disabled={false} onChange={vi.fn()} />
    </I18nProvider>,
  );
}
afterEach(() => cleanup());

describe('agent vs model selectors', () => {
  it('the model selector does not repeat the agent name when both are present', () => {
    renderPair([untiered], 'assistant');
    const agentButton = screen.getByRole('button', { name: /^Agent: TuGPT Assistant/ });
    expect(agentButton.textContent).toContain('TuGPT Assistant');
    const modelButton = screen.getByRole('button', { name: /^Assistant capability:/ });
    expect(modelButton.textContent).not.toContain('TuGPT Assistant');
    expect(modelButton.textContent).toContain('Capability');
    expect(modelButton.getAttribute('aria-label')).toBe('Assistant capability: Capability');
  });

  it('the model selector shows the customer tier when the backend supplies one', () => {
    renderPair([tiered], tiered.key);
    const modelButton = screen.getByRole('button', { name: 'Assistant capability: Standard' });
    expect(modelButton.textContent).toContain('Standard');
    expect(modelButton.textContent).not.toContain('TuGPT Assistant');
  });

  it('the open model list names the model, not the agent', async () => {
    renderPair([untiered], 'assistant');
    fireEvent.click(screen.getByRole('button', { name: /^Assistant capability:/ }));
    const option = await screen.findByRole('option');
    expect(option.textContent).toContain('Capability');
    expect(option.textContent).not.toContain('TuGPT Assistant');
  });
});
