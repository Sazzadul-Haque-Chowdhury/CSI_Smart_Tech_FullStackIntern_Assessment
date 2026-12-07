import { Injectable, Logger } from '@nestjs/common';
import type { ControllerCommand, ControllerResponse, Signals } from '../domain/types';

/**
 * Controller adapter. In production this would talk to a PLC (Modbus/OPC-UA/MQTT).
 * Here it simulates one physical signal controller per junction.
 *
 * Behaviours:
 *   AUTO_ACK - ACK every command after `ackDelayMs`
 *   MANUAL   - hold commands until POST /api/controller/ack answers them
 *   NACK     - reject every command
 *   OFFLINE  - the adapter reports the controller unreachable
 */
export const SIM_BEHAVIORS = ['AUTO_ACK', 'MANUAL', 'NACK', 'OFFLINE'] as const;
export type SimBehavior = (typeof SIM_BEHAVIORS)[number];

export type ResponseHandler = (junctionId: string, commandId: string, response: ControllerResponse) => void;

interface SimState {
  behavior: SimBehavior;
  ackDelayMs: number;
  lastCommand: { commandId: string; signals: Signals; receivedAt: number; answered: ControllerResponse | null } | null;
  /** Signals the "physical" lamps show (only changes on ACK). */
  lamps: Signals | null;
}

@Injectable()
export class ControllerSimulatorService {
  private readonly logger = new Logger('ControllerSim');
  private readonly sims = new Map<string, SimState>();
  private handler: ResponseHandler | null = null;

  onResponse(handler: ResponseHandler) {
    this.handler = handler;
  }

  private sim(junctionId: string): SimState {
    let s = this.sims.get(junctionId);
    if (!s) {
      s = { behavior: 'AUTO_ACK', ackDelayMs: 300, lastCommand: null, lamps: null };
      this.sims.set(junctionId, s);
    }
    return s;
  }

  /** Called by the runtime after the state change has been committed. Never blocks. */
  send(cmd: ControllerCommand) {
    const s = this.sim(cmd.junctionId);
    s.lastCommand = { commandId: cmd.commandId, signals: cmd.signals, receivedAt: Date.now(), answered: null };
    switch (s.behavior) {
      case 'AUTO_ACK':
        this.respondLater(cmd.junctionId, cmd.commandId, 'ACK', s.ackDelayMs);
        break;
      case 'NACK':
        this.respondLater(cmd.junctionId, cmd.commandId, 'NACK', s.ackDelayMs);
        break;
      case 'OFFLINE':
        this.respondLater(cmd.junctionId, cmd.commandId, 'OFFLINE', 50);
        break;
      case 'MANUAL':
        break; // wait for operator
    }
  }

  /** Answer a specific (or the latest) command, optionally after a delay (delayed ACK). */
  respond(junctionId: string, response: ControllerResponse, commandId?: string, delayMs = 0) {
    const s = this.sim(junctionId);
    const id = commandId ?? s.lastCommand?.commandId;
    if (!id) return null;
    this.respondLater(junctionId, id, response, delayMs);
    return { commandId: id, deliverAt: new Date(Date.now() + delayMs).toISOString() };
  }

  setBehavior(junctionId: string, behavior: SimBehavior, ackDelayMs?: number) {
    const s = this.sim(junctionId);
    s.behavior = behavior;
    if (ackDelayMs !== undefined) s.ackDelayMs = ackDelayMs;
    // Re-deliver the outstanding command under the new behaviour (e.g. controller comes back online).
    if (s.lastCommand && !s.lastCommand.answered && behavior !== 'MANUAL') {
      this.send({ junctionId, commandId: s.lastCommand.commandId, signals: s.lastCommand.signals, sentAt: Date.now() });
    }
    return this.status(junctionId);
  }

  status(junctionId: string) {
    const s = this.sim(junctionId);
    return {
      junction_id: junctionId,
      behavior: s.behavior,
      ack_delay_ms: s.ackDelayMs,
      last_command: s.lastCommand
        ? { command_id: s.lastCommand.commandId, signals: s.lastCommand.signals, answered: s.lastCommand.answered }
        : null,
      lamps: s.lamps,
    };
  }

  private respondLater(junctionId: string, commandId: string, response: ControllerResponse, delayMs: number) {
    setTimeout(() => {
      const s = this.sim(junctionId);
      if (s.lastCommand?.commandId === commandId) {
        s.lastCommand.answered = response;
        if (response === 'ACK') s.lamps = s.lastCommand.signals;
      }
      this.logger.debug(`${junctionId} ${commandId} -> ${response}`);
      this.handler?.(junctionId, commandId, response);
    }, Math.max(0, delayMs));
  }
}
