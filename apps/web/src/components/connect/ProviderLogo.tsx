import { LOGO_ASSETS, type BrandMark } from '@/lib/connect-ui/catalogue';
import s from './connect.module.css';

/**
 * Provider logo for a marketplace card.
 *
 * When a licensed official asset exists in public/brands/ (registered in
 * LOGO_ASSETS), it is rendered as-is. Otherwise the tile shows the
 * provider's real wordmark in its real brand colour — recognisable brand
 * presentation without a generic single-letter avatar and without
 * hotlinking an external logo URL.
 */
export function ProviderLogo({ id, name, brand }: { id: string; name: string; brand: BrandMark }) {
  const asset = LOGO_ASSETS[id];
  if (asset) {
    return (
      <span className={s.logoAsset}>
        {/* Official brand asset from the local assets folder (public/brands). */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={asset} alt="" aria-hidden="true" />
      </span>
    );
  }
  return (
    <span
      className={s.logoTile}
      style={{ background: brand.color, color: brand.onColor ?? '#fff' }}
      role="img"
      aria-label={name}
    >
      {brand.wordmark}
    </span>
  );
}
