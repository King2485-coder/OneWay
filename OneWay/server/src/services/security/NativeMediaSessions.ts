// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {ICallRegistry} from '../CallRegistry';
export type NativeMediaPurpose='call'|'chirp';
export type NativeMediaSession={id:string;purpose:NativeMediaPurpose;roomName:string;initiator:string;participants:string[];accepted:boolean;active:boolean;expiresAt:number};
export type NativeMediaLookup=(purpose:NativeMediaPurpose,id:string)=>Promise<NativeMediaSession|null>;
export function nativeCallSnapshot(registry:ICallRegistry,id:string):NativeMediaSession|null {
  const call=registry.get(id);
  if(!call||call.groupMembers||call.callerId===call.calleeId||call.roomName!==`ow-call-${id}`||
    call.participants.some(p=>![call.callerId,call.calleeId].includes(p)))return null;
  return{id,purpose:'call',roomName:call.roomName,initiator:call.callerId,participants:[call.callerId,call.calleeId],
    accepted:['accepted','joining','connected','reconnecting'].includes(call.status),
    active:!call.endedAt&&['ringing','accepting','accepted','joining','connected','reconnecting'].includes(call.status),
    expiresAt:call.createdAt+24*3600000};
}
