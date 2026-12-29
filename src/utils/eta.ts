/// Remaining time in calm steps: 5 s below a minute, 10 s below ten minutes,
/// whole minutes above. To the second it jumps with every estimate.
export function formatEta(seconds: number | null): string | null {
  if (seconds == null) return null;
  if (seconds <= 55) return `${Math.max(5, Math.ceil(seconds / 5) * 5)}\u00a0s`;
  if (seconds < 595) {
    const total = Math.ceil(seconds / 10) * 10;
    const rest = total % 60;
    return `${Math.floor(total / 60)}\u00a0min${rest > 0 ? ` ${rest}\u00a0s` : ""}`;
  }
  return `${Math.ceil(seconds / 60)}\u00a0min`;
}
