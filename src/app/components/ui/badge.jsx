import { cva } from 'class-variance-authority';
import { cn } from './utils';

// shadcn-style Badge. Secondary is the monochrome chip used for the job
// status in the workspace top bar; sky marks an active state only.
const badgeVariants = cva(
  'inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-semibold transition-colors focus:outline-none focus:ring-1 focus:ring-ring',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary text-primary-foreground shadow-sm',
        secondary: 'border-border bg-secondary text-secondary-foreground',
        outline: 'text-foreground',
        sky: 'border-transparent bg-sky text-black shadow-sm',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

function Badge({ className, variant, ...props }) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}

export { Badge, badgeVariants };
