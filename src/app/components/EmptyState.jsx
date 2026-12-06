import { colors, typography } from '../theme';

export default function EmptyState({ icon: Icon = null, title, description = null, action = null, style }) {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-start',
        gap: 10,
        padding: '24px 0',
        ...style,
      }}
    >
      {Icon && <Icon size={28} color={colors.textMuted} aria-hidden="true" />}
      {title && (
        <p style={{ fontSize: typography.sizes.lg, fontWeight: typography.weights.semibold, color: colors.text, margin: 0, lineHeight: typography.lineHeights.tight }}>
          {title}
        </p>
      )}
      {description && (
        <p style={{ fontSize: typography.sizes.base, color: colors.textMuted, margin: 0, lineHeight: typography.lineHeights.normal, maxWidth: 460 }}>
          {description}
        </p>
      )}
      {action}
    </div>
  );
}
