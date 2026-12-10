// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { createRef } from 'react';
import { I18nProvider } from '@/i18n/provider';
import { Composer, type ComposerProps } from './Composer';
import type { UploadItem } from './useChatSession';

const base: ComposerProps = {
  draft: '', attached: [], matches: [], pickerIndex: 0, showPicker: false, activeOption: undefined,
  listId: 'picker', models: [], modelKey: '', model: null, busy: false, disabled: false,
  inputRef: createRef<HTMLTextAreaElement>(), files: [], fileNotice: null, uploadCap: 'available',
  length: 0, overLimit: false,
  onDraft: vi.fn(), onKey: vi.fn(), onChoose: vi.fn(), onDetach: vi.fn(), onModel: vi.fn(),
  onApps: vi.fn(), onFiles: vi.fn(), onRemoveFile: vi.fn(), onRemoveUpload: vi.fn(),
  onRetryUpload: vi.fn(), onSend: vi.fn(), onStop: vi.fn(),
};

const upload = (over: Partial<UploadItem>): UploadItem => ({
  id: 'u1', name: 'photo.png', size: 2048, status: 'ready', fileId: 'f1', attachedTo: null, message: null, ...over,
});

function renderComposer(uploads: UploadItem[]) {
  return render(
    <I18nProvider locale="en">
      <Composer {...base} uploads={uploads} />
    </I18nProvider>,
  );
}
afterEach(() => cleanup());

describe('Composer attachment previews', () => {
  it('shows a thumbnail for an image upload that carries a local preview', () => {
    const { container } = renderComposer([upload({ previewUrl: 'blob:preview-1' })]);
    const img = container.querySelector('img');
    expect(img?.getAttribute('src')).toBe('blob:preview-1');
    expect(container.textContent).toContain('photo.png');
  });

  it('shows no thumbnail for a non-image upload, only its icon, name and size', () => {
    const { container } = renderComposer([upload({ id: 'u2', name: 'contract.pdf', previewUrl: null })]);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('contract.pdf');
    expect(container.textContent).toContain('2 KB');
  });

  it('an image without a preview URL falls back to the status icon, never a fabricated URL', () => {
    const { container } = renderComposer([upload({ previewUrl: null })]);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('photo.png');
  });
});
