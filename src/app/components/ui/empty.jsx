import React from 'react'; import {cn} from './utils';
const Empty=({className,...p})=><div className={cn('flex min-w-0 flex-1 flex-col items-center justify-center gap-6 rounded-lg border-dashed p-6 text-center text-balance md:p-12',className)} {...p}/>;
const EmptyHeader=({className,...p})=><div className={cn('flex max-w-sm flex-col items-center gap-2 text-center',className)} {...p}/>;
const EmptyTitle=({className,...p})=><div className={cn('text-lg font-medium tracking-tight',className)} {...p}/>;
const EmptyDescription=({className,...p})=><div className={cn('text-sm/relaxed text-muted-foreground',className)} {...p}/>;
const EmptyContent=({className,...p})=><div className={cn('flex w-full max-w-sm min-w-0 flex-col items-center gap-4 text-balance',className)} {...p}/>;
export {Empty,EmptyHeader,EmptyTitle,EmptyDescription,EmptyContent};
