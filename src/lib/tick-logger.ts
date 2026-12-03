/**
 * Timestamped logger for scheduler/tick modules. A logging failure is
 * swallowed so it can never break the tick that produced the line.
 */

type TickLog = (line: string) => void;

export function createTickLogger(module: string, log: TickLog = console.log): TickLog {
  return (line) => {
    try {
      log(`[${new Date().toISOString()}] [${module}] ${line}`);
    } catch {}
  };
}
