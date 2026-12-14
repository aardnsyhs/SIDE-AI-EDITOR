import React from 'react'; import * as P from '@radix-ui/react-popover'; import {cn} from './utils';
const Popover=P.Root, PopoverTrigger=P.Trigger, PopoverAnchor=P.Anchor;
const PopoverContent=React.forwardRef(({className,align='center',sideOffset=4,...p},r)=><P.Portal><P.Content ref={r} align={align} sideOffset={sideOffset} className={cn('z-50 w-72 rounded-md border bg-popover p-4 text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',className)} {...p}/></P.Portal>); PopoverContent.displayName=P.Content.displayName;
export {Popover,PopoverTrigger,PopoverContent,PopoverAnchor};
