/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface IconProps {
    size?: number;
    className?: string;
}

export function SearchIcon({ size = 18, className }: IconProps) {
    return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" aria-hidden>
            <path fill="currentColor" fillRule="evenodd" d="M15.62 17.03a9 9 0 1 1 1.41-1.41l4.68 4.67a1 1 0 0 1-1.42 1.42l-4.67-4.68ZM17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z" clipRule="evenodd" />
        </svg>
    );
}

export function CloseIcon({ size = 16, className }: IconProps) {
    return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" aria-hidden>
            <path fill="currentColor" d="M17.3 18.7a1 1 0 0 0 1.4-1.4L13.42 12l5.3-5.3a1 1 0 0 0-1.42-1.4L12 10.58l-5.3-5.3a1 1 0 0 0-1.4 1.42L10.58 12l-5.3 5.3a1 1 0 1 0 1.42 1.4L12 13.42l5.3 5.3Z" />
        </svg>
    );
}

export function CheckIcon({ size = 12, className }: IconProps) {
    return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" aria-hidden>
            <path fill="currentColor" d="M8.99 15.58 4.7 11.3a1 1 0 0 0-1.41 1.41l5 5a1 1 0 0 0 1.41 0l11-11a1 1 0 1 0-1.41-1.41L8.99 15.58Z" />
        </svg>
    );
}

export function ChevronIcon({ size = 16, className }: IconProps) {
    return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" aria-hidden>
            <path fill="currentColor" d="M5.3 9.3a1 1 0 0 1 1.4 0l5.3 5.29 5.3-5.3a1 1 0 1 1 1.4 1.42l-6 6a1 1 0 0 1-1.4 0l-6-6a1 1 0 0 1 0-1.42Z" />
        </svg>
    );
}

export function PlusIcon({ size = 20, className }: IconProps) {
    return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" aria-hidden>
            <path fill="currentColor" d="M13 5a1 1 0 1 0-2 0v6H5a1 1 0 1 0 0 2h6v6a1 1 0 1 0 2 0v-6h6a1 1 0 1 0 0-2h-6V5Z" />
        </svg>
    );
}

export function GlobeIcon({ size = 20, className }: IconProps) {
    return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" aria-hidden>
            <path fill="currentColor" fillRule="evenodd" d="M12 23a11 11 0 1 0 0-22 11 11 0 0 0 0 22Zm-1.99-2.12A9 9 0 0 1 3.06 13h3.97c.12 2.95.98 5.71 2.98 7.88ZM9.03 13h5.94c-.14 2.61-1.03 4.94-2.97 6.8-1.94-1.86-2.83-4.19-2.97-6.8Zm5.94-2H9.03c.14-2.61 1.03-4.94 2.97-6.8 1.94 1.86 2.83 4.19 2.97 6.8Zm2 2c-.12 2.95-.98 5.71-2.98 7.88A9 9 0 0 0 20.94 13h-3.97Zm3.97-2h-3.97c-.12-2.95-.98-5.71-2.98-7.88A9 9 0 0 1 20.94 11ZM7.03 11c.12-2.95.98-5.71 2.98-7.88A9 9 0 0 0 3.06 11h3.97Z" clipRule="evenodd" />
        </svg>
    );
}
