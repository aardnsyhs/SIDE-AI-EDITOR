import { colors, radii, shadows, spacing } from '../theme';

export default function Card({ children, style, as: Component = 'div', ...rest }) {
  return (
    <Component
      style={{
        background: colors.surface,
        border: `1px solid ${colors.border}`,
        borderRadius: radii.lg,
        boxShadow: shadows.card,
        padding: spacing.lg,
        ...style,
      }}
      {...rest}
    >
      {children}
    </Component>
  );
}
