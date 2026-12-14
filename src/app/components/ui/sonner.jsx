import React from 'react'; import {Toaster as S} from 'sonner';
const Toaster=({...p})=><S theme='dark' className='toaster group' toastOptions={{classNames:{toast:'group toast group-[.toaster]:bg-background group-[.toaster]:text-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg',description:'group-[.toast]:text-muted-foreground',actionButton:'group-[.toast]:bg-primary group-[.toast]:text-primary-foreground',cancelButton:'group-[.toast]:bg-muted group-[.toast]:text-muted-foreground'}}} {...p}/>;
export {Toaster};
