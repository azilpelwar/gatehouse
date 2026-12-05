import type { IconType } from 'react-icons';
import {
  LiaCheckSolid,
  LiaChevronRightSolid,
  LiaExclamationCircleSolid,
  LiaHomeSolid,
  LiaInboxSolid,
  LiaInfoCircleSolid,
  LiaMoonSolid,
  LiaPlusSolid,
  LiaSearchSolid,
  LiaSignOutAltSolid,
  LiaSpinnerSolid,
  LiaSunSolid,
  LiaTimesSolid,
} from 'react-icons/lia';

/**
 * The one icon set: Line Awesome via react-icons/lia. Add new icons to this map by semantic name and use
 * <Icon name="..." /> everywhere. Never import another icon library or hand-draw SVG icons.
 */
const icons = {
  add: LiaPlusSolid,
  check: LiaCheckSolid,
  chevron: LiaChevronRightSolid,
  close: LiaTimesSolid,
  empty: LiaInboxSolid,
  error: LiaExclamationCircleSolid,
  home: LiaHomeSolid,
  info: LiaInfoCircleSolid,
  logout: LiaSignOutAltSolid,
  moon: LiaMoonSolid,
  search: LiaSearchSolid,
  spinner: LiaSpinnerSolid,
  sun: LiaSunSolid,
} satisfies Record<string, IconType>;

export type IconName = keyof typeof icons;

interface IconProps {
  name: IconName;
  /** 16–20 in UI chrome, 18 inside wells. */
  size?: number;
  className?: string;
  /** Only set when the icon is the only content of a control; otherwise it is decorative. */
  label?: string;
}

export function Icon({ name, size = 18, className = '', label }: IconProps) {
  const Glyph = icons[name];
  return label ? (
    <Glyph size={size} className={className} role="img" aria-label={label} />
  ) : (
    <Glyph size={size} className={className} aria-hidden="true" focusable="false" />
  );
}
