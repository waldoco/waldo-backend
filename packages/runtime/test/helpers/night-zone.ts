// A fixed-offset zone where it is 03:00 at the given moment. The owner object's alarm also runs Waldo's own baseline runs
// (Brief 07:30, Check-in 13:00, Close 21:00 in the owner's zone), and a new owner's slot up to an hour past still runs. A
// suite that counts the owner's model turns sets the owner here, so a baseline run never lands inside it, whatever hour it runs.
export const nightZone = (at = new Date()): string => {
  const ahead = (27 - at.getUTCHours()) % 24, offset = ahead > 14 ? ahead - 24 : ahead;
  return offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
};
