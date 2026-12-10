import s from './connect.module.css';

export interface CatalogueEmptyStateProps { title: string; body: string }

/**
 * The catalogue loaded successfully but the registry returned no provider
 * rows for this organization. Without this card the page showed an empty
 * grid, which a first-run customer cannot tell apart from a failure (the
 * load-failure state is separate and looks different on purpose).
 */
export function CatalogueEmptyState({ title, body }: CatalogueEmptyStateProps) {
  return (
    <section className={s.card} data-testid="connect-empty">
      <h2>{title}</h2>
      <p className={s.muted}>{body}</p>
    </section>
  );
}
