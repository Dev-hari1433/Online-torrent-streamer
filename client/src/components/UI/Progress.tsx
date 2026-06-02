import React from 'react';
import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

interface ProgressProps {
  value: number;
  className?: string;
  indicatorClassName?: string;
  color?: 'primary' | 'accent' | 'success';
}

export const Progress: React.FC<ProgressProps> = ({
  value,
  className,
  indicatorClassName,
  color = 'primary',
}) => {
  const normalizedValue = Math.max(0, Math.min(100, value));

  const bgColors = {
    primary: "bg-primary shadow-sm shadow-primary/20",
    accent: "bg-accent shadow-sm shadow-accent/20",
    success: "bg-emerald-500 shadow-sm shadow-emerald-500/20",
  };

  return (
    <div className={twMerge(clsx("w-full bg-slate-800 rounded-full h-2 overflow-hidden", className))}>
      <div
        className={twMerge(
          clsx(
            "h-full rounded-full transition-all duration-300 ease-out",
            bgColors[color],
            indicatorClassName
          )
        )}
        style={{ width: `${normalizedValue}%` }}
      />
    </div>
  );
};
