import type { RawSettings } from '../../routes/settings';
import type { INotifier } from './types';

function normalizeChannel(channel: string): string {
  return channel.trim().toLowerCase();
}

export class NotifierRegistry {
  private readonly notifiers = new Map<string, INotifier>();

  register(notifier: INotifier): void {
    const key = normalizeChannel(notifier.channel);
    if (!key) {
      throw new Error('Notifier channel name must be non-empty');
    }
    this.notifiers.set(key, notifier);
  }

  get(channel: string): INotifier | undefined {
    return this.notifiers.get(normalizeChannel(channel));
  }

  isChannelEnabled(channel: string, settings: RawSettings): boolean {
    const notifier = this.get(channel);
    return notifier ? notifier.isEnabled(settings) : false;
  }

  listEnabledChannels(settings: RawSettings): string[] {
    const enabled: string[] = [];
    for (const [channel, notifier] of this.notifiers.entries()) {
      if (notifier.isEnabled(settings)) {
        enabled.push(channel);
      }
    }
    return enabled;
  }

  listChannels(): string[] {
    return Array.from(this.notifiers.keys());
  }
}
