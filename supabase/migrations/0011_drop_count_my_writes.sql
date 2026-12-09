-- Contract: count_my_writes (0001) let a cook count their own writes for hourly limits. Since 0007
-- the database enforces those limits itself, and no Worker version has ever called it, so the
-- running Worker loses nothing when it goes.
drop function public.count_my_writes(text, timestamptz);
