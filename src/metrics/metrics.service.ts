import { Injectable } from '@nestjs/common';

@Injectable()
export class MetricsService {
  private readonly counters = new Map<string, number>();
  private inconsistencyCount = 0;

  increment(name: string, by = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + by);
  }

  setInconsistencies(count: number): void {
    this.inconsistencyCount = count;
  }

  render(extra: string[] = []): string {
    const lines = [
      '# HELP booking_http_requests_total HTTP requests by status class',
      '# TYPE booking_http_requests_total counter',
    ];
    for (const [name, value] of this.counters) {
      lines.push(`booking_http_requests_total{status="${name}"} ${value}`);
    }
    lines.push(
      '# HELP booking_inconsistencies Booking or inventory consistency alerts',
      '# TYPE booking_inconsistencies gauge',
      `booking_inconsistencies ${this.inconsistencyCount}`,
      ...extra,
    );
    return `${lines.join('\n')}\n`;
  }
}
