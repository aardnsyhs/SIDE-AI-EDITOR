import React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva } from 'class-variance-authority';
import { cn } from './utils';

// shadcn-style Button (2026-12-07). Variants mirror the AppButton roles
// one-to-one (AppButton was deleted 2026-12-07 after full migration):
// default is the white primary fill, secondary is the raised surface,
// ghost is muted text on transparent, danger is transparent with muted
// secondary text and a strong border (it was never red), sky is the
// single chromatic accent and is used only for active states (BGM
// attached, Fokus Preview on). Heights: AppButton md rendered 39px and
// sm 30px including the 1px border, so migrated call sites pin
// h-[39px] / h-[30px]; call sites that still pass an inline style use
// h-auto plus leading-normal so the style padding and the inherited 1.5
// line-height set the height exactly as before. Plain default/ghost
// call sites also pin their 1px border (border-primary /
// border-transparent) because this component's default and ghost
// variants are borderless by shadcn convention.
// The sky focus ring comes from globals.css (:focus-visible).
const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground shadow-sm hover:bg-primary/90',
        secondary:
          'bg-secondary text-secondary-foreground border border-border shadow-sm hover:bg-secondary/80',
        outline:
          'border border-input bg-transparent shadow-sm hover:bg-accent hover:text-accent-foreground',
        ghost: 'text-muted-foreground hover:bg-accent hover:text-accent-foreground',
        danger:
          'bg-transparent text-[#d4d4d4] border border-[#383838] shadow-none hover:bg-accent hover:text-accent-foreground',
        sky: 'bg-sky text-black shadow-sm hover:bg-sky/90',
      },
      size: {
        sm: 'h-8 px-3 text-xs',
        default: 'h-9 px-4',
        lg: 'h-10 px-6',
        icon: 'h-8 w-8',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

const Button = React.forwardRef(function Button(
  { className, variant, size, asChild = false, ...props },
  ref,
) {
  const Comp = asChild ? Slot : 'button';
  return (
    <Comp
      className={cn(buttonVariants({ variant, size, className }))}
      ref={ref}
      {...props}
    />
  );
});
Button.displayName = 'Button';

export { Button, buttonVariants };
