export type Visit = {
  id: string;
  name: string;
  kind: string;
  start: string;
  end: string | null;
  venue: string | null;
  venueName: string | null;
  city: string | null;
  attended: boolean;
};

export type AttendedSet = {
  visit: string;
  id: string;
  day: string;
  label: string;
  venue: string | null;
  venueName: string | null;
  city: string | null;
  rating: number | null;
};

export function confirmedVisitDays(visit: Visit, sets: AttendedSet[]) {
  const days = sets.map(({ day }) => day);
  if (visit.attended && (!visit.end || visit.end === visit.start))
    days.push(visit.start);
  return [...new Set(days)].sort();
}

export const isShow = ({ kind }: Visit) =>
  ["concert", "festival", "comedy", "theater"].includes(kind);
