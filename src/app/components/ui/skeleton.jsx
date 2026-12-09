import { cn } from './utils';

// shadcn-style Skeleton. Muted monochrome block with a pulse; used for the
// Dashboard and Library loading states so the card grids do not pop in
// from a bare "Loading..." line. No Radix primitive, no new dependency.
function Skeleton({ className, ...props }) {
  return (
    <div
      className={cn('animate-pulse rounded-md bg-muted', className)}
      {...props}
    />
  );
}

export { Skeleton };
