/**
 * WebSocket Module - Enhanced Real-time Streaming
 * Exports all WebSocket-related components
 */

import { getEventBus, EVENT_TYPES, WILDCARDS } from './event-bus.js';
import { getWebSocketManager, WebSocketClient } from './ws-manager.js';
import { getTransactionPipeline, PIPELINE_STAGES } from './transaction-pipeline.js';
import { handleMessage, registerCommand } from './message-handlers.js';

export {
  getEventBus, EVENT_TYPES, WILDCARDS, getWebSocketManager, WebSocketClient,
  getTransactionPipeline, PIPELINE_STAGES, handleMessage, registerCommand
};

export default {
  getEventBus,
  getWebSocketManager,
  getTransactionPipeline,
  handleMessage,
  registerCommand,
  EVENT_TYPES,
  WILDCARDS,
  PIPELINE_STAGES
};
