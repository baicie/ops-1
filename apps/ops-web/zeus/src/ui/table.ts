/**
 * Record-table layout utilities for the Zeus candidate.
 *
 * These class strings mirror the shared `@opsweave/ui/table-kit` record layout
 * (which is a React module and therefore cannot be imported by the candidate).
 * At >= 769px the table is a normal `.ow-table`; below 768px each row becomes
 * a label/value card so a phone never squeezes a status or instance count into
 * a vertical column of single characters.
 */
export const STACK_TABLE = 'max-[768px]:block';
export const STACK_HEAD = 'max-[768px]:hidden';
export const STACK_BODY = 'max-[768px]:block';
export const STACK_ROW = 'max-[768px]:flex max-[768px]:flex-col max-[768px]:px-3 max-[768px]:py-2';
export const STACK_CELL =
  'max-[768px]:flex max-[768px]:items-start max-[768px]:justify-between '
  + 'max-[768px]:gap-3 max-[768px]:border-0 max-[768px]:!px-1 max-[768px]:!py-1 '
  + 'max-[768px]:text-right';
export const STACK_LABEL =
  'hidden shrink-0 whitespace-nowrap text-muted-foreground max-[768px]:inline';
export const STACK_VALUE =
  'flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 max-[768px]:justify-end';
