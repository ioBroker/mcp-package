/**
 * Device detection utilities, ported from the ioBroker n8n nodes
 * (`IoBrokerNodes/DevicesUtils.ts`).
 *
 * Uses the ioBroker type detector (https://github.com/ioBroker/ioBroker.type-detector)
 * to turn raw states/channels/devices into "controls" (functional devices) and groups
 * them into an AI-friendly structure of rooms -> devices -> named controls.
 *
 * All object reads accept an optional `{ user }` so the detection respects the ACLs of
 * the user of the MCP request (see McpServer).
 */
import ChannelDetector, { type DetectOptions, type ExternalDetectorState, Types } from '@iobroker/type-detector';

/** Read options passed through to `getObjectViewAsync` (currently only the ACL user). */
export interface ReadOptions {
    user?: `system.user.${string}`;
}

export type SmartNameObject = { [lang in ioBroker.Languages]?: string } & {
    smartType?: string | null;
    byON?: string | null;
    toggle?: boolean;
};
export type SmartName = null | false | string | SmartNameObject;

/** Detector state enriched with the concrete object id, smart name and common metadata. */
export interface IotExternalDetectorState extends ExternalDetectorState {
    id: string;
    smartName: SmartName | undefined;
    common: {
        min?: number;
        max?: number;
        unit?: string;
        type?: ioBroker.CommonType;
        states?: { [value: string]: string };
        role?: string;
        name?: ioBroker.StringOrTranslated;
        icon?: string;
        color?: string;
    };
}

export interface IotExternalPatternControl {
    states: IotExternalDetectorState[];
    type: Types;
    enumRequired?: boolean;
    object?: {
        id: string;
        type: ioBroker.ObjectType;
        common: ioBroker.StateCommon | ioBroker.ChannelCommon | ioBroker.DeviceCommon;
        autoDetected: boolean;
        toggle?: boolean;
        smartName?: SmartName;
    };
    groupNames: string[];
    room?: {
        id: string;
        common: ioBroker.EnumCommon;
    };
    functionality?: {
        id: string;
        common: ioBroker.EnumCommon;
    };
}

/**
 * Checks whether the provided value is a valid smart name.
 *
 * @param smartName The value to check
 * @param lang Configured language
 * @returns True if a valid smart name, false - otherwise.
 */
export function isValidSmartName(smartName: SmartName | undefined, lang: ioBroker.Languages): boolean {
    let name = smartName;
    if (smartName === false || smartName === 'ignore') {
        return false;
    }
    if (smartName && typeof smartName === 'object') {
        name = smartName[lang] || smartName.en || smartName.de;
    }
    return ![null, undefined, 'ignore', false].includes(name as string);
}

function isRoom(enumObject: ioBroker.EnumObject): boolean {
    return enumObject?._id?.startsWith('enum.rooms.');
}

function isFunctionality(enumObject: ioBroker.EnumObject): boolean {
    return enumObject?._id?.startsWith('enum.functions.');
}

async function allEnums(adapter: ioBroker.Adapter, options?: ReadOptions): Promise<ioBroker.EnumObject[]> {
    const result = await adapter.getObjectViewAsync('system', 'enum', {}, options);
    return result.rows.map(row => row.value);
}

function parentOf(id: string): string {
    const parts = (id || '').split('.');
    parts.pop();
    return parts.join('.');
}

async function allObjects(adapter: ioBroker.Adapter, options?: ReadOptions): Promise<Record<string, ioBroker.Object>> {
    const states = await adapter.getObjectViewAsync('system', 'state', {}, options);
    const channels = await adapter.getObjectViewAsync('system', 'channel', {}, options);
    const devices = await adapter.getObjectViewAsync('system', 'device', {}, options);
    const enums = await adapter.getObjectViewAsync('system', 'enum', {}, options);

    return (states.rows as { id: string; value: ioBroker.Object }[])
        .concat(channels.rows)
        .concat(devices.rows)
        .concat(enums.rows)
        .reduce(
            (obj, item) => (
                (obj[item.id] = {
                    common: item.value?.common,
                    type: item.value?.type,
                } as ioBroker.Object),
                obj
            ),
            {} as Record<string, ioBroker.Object>,
        );
}

function getSmartNameFromObj(
    obj: ioBroker.Object | ioBroker.StateCommon,
    instanceId: string,
    noCommon?: boolean,
): undefined | false | SmartNameObject {
    if (!obj) {
        return undefined;
    }
    let result: undefined | false | SmartNameObject;
    // If it is a common object
    if (!(obj as ioBroker.StateObject).common) {
        result = (obj as ioBroker.StateCommon).smartName as undefined | false | SmartNameObject;
    } else if (!noCommon) {
        result = (obj as ioBroker.StateObject).common.smartName as undefined | false | SmartNameObject;
    } else {
        const custom = (obj as ioBroker.StateObject).common.custom;
        if (!custom) {
            return undefined;
        }
        result = custom[instanceId] ? custom[instanceId].smartName : undefined;
    }
    if (result && typeof result === 'string') {
        if (result === 'ignore') {
            return false;
        }
        return {
            en: result,
        };
    }
    return result;
}

async function functionalitiesAndRooms(
    adapter: ioBroker.Adapter,
    options?: ReadOptions,
): Promise<[ioBroker.EnumObject[], ioBroker.EnumObject[]]> {
    const enumerations = await allEnums(adapter, options);
    // skip empty enums (with no members, i.e. states, assigned). An enum with `smartName: false` is only hidden
    // from the smart home (iot): it is still the room of its devices, and without it they had no room at all.
    const notEmptyRoomsAndFunctionalities = enumerations.filter(item => item?.common?.members?.length);
    // all enums that are of type 'function'
    const functionalities = notEmptyRoomsAndFunctionalities.filter(item => isFunctionality(item));
    // all enums, that are of type 'room'
    const rooms = notEmptyRoomsAndFunctionalities.filter(item => isRoom(item));
    return [functionalities, rooms];
}

/**
 * The channel of an object: the object itself, or the parent of a state. The states of a device without channels
 * lie directly below the device (e.g. `alias.0.lamps.Kitchen.state`), so it takes the place of the channel.
 *
 * @param id ID of the object
 * @param objects all objects
 */
function getChannelId(id: string, objects: Record<string, ioBroker.Object>): string | null {
    if (objects[id]?.type === 'channel') {
        return id;
    }

    if (objects[id]?.type === 'state') {
        const channelId = parentOf(id);
        if (objects[channelId]?.type === 'channel' || objects[channelId]?.type === 'device') {
            return channelId;
        }
    }
    return null;
}

function getDeviceId(id: string, objects: Record<string, ioBroker.Object>): string | null {
    const channelId = getChannelId(id, objects);
    if (channelId) {
        const deviceId = parentOf(channelId);
        if (objects[deviceId] && (objects[deviceId].type === 'device' || objects[deviceId].type === 'channel')) {
            return deviceId;
        }
    }
    return null;
}

/**
 * Inspects all objects (states, channels and devices) and tries to identify so-called 'controls'
 *
 * To identify the controls, the ioBroker type detector library is used (https://github.com/ioBroker/ioBroker.type-detector).
 *
 * @param adapter The adapter instance
 * @param lang language
 * @param options read options (ACL user)
 * @returns An array containing the detected controls
 */
export async function controls(
    adapter: ioBroker.Adapter,
    lang: ioBroker.Languages,
    options?: ReadOptions,
): Promise<IotExternalPatternControl[]> {
    // here we collect ids to inspect
    const list: string[] = [];

    // fetch all objects (states, channels and devices in terms of iobroker)
    const devicesObject = await allObjects(adapter, options);
    // fetch all defined rooms and functions (enumerations)
    const [functionalities, rooms] = await functionalitiesAndRooms(adapter, options);

    // every member of a function enumeration is added to the list of ids to inspect
    functionalities.forEach(functionEnumItem => {
        functionEnumItem.common.members?.forEach(id => {
            const smartName = getSmartNameFromObj(devicesObject[id], adapter.namespace);

            const objType = devicesObject[id]?.type;
            if (
                devicesObject[id]?.common &&
                (objType === 'state' || objType === 'channel' || objType === 'device') &&
                !list.includes(id) &&
                smartName !== false // if the device is not disabled
            ) {
                list.push(id);
            }
        });
    });

    // a member of a room enumeration is only added if neither its parent (channel) nor its grandparent (device) is in
    rooms.forEach(roomEnumItem => {
        roomEnumItem.common.members?.forEach(id => {
            if (!devicesObject[id]) {
                return;
            }
            const smartName = getSmartNameFromObj(devicesObject[id], adapter.namespace);
            const objType = devicesObject[id].type;
            if (
                devicesObject[id]?.common &&
                (objType === 'state' || objType === 'channel' || objType === 'device') &&
                !list.includes(id) &&
                smartName !== false // if the device is not disabled
            ) {
                const channelId = getChannelId(id, devicesObject);
                if (channelId) {
                    if (!list.includes(channelId)) {
                        const deviceId = getDeviceId(id, devicesObject);
                        if (deviceId) {
                            if (!list.includes(deviceId)) {
                                list.push(id);
                            }
                        } else {
                            list.push(id);
                        }
                    }
                } else {
                    list.push(id);
                }
            }
        });
    });

    // all ids, i.e. ids of all iobroker states/channels/devices
    const keys = Object.keys(devicesObject).sort();

    // Also inspect every alias.0 channel/device/state, even when it is not a member of any room or
    // function enum — otherwise alias devices assigned to no enum are never detected. Duplicate ids are
    // harmless: the detector below dedupes via the shared `usedIds`.
    keys.forEach(id => {
        if (!id.startsWith('alias.0.')) {
            return;
        }
        const obj = devicesObject[id];
        const objType = obj?.type;
        if (
            !obj?.common ||
            (objType !== 'state' && objType !== 'channel' && objType !== 'device') ||
            list.includes(id) ||
            getSmartNameFromObj(obj, adapter.namespace) === false
        ) {
            return;
        }
        // Prefer the enclosing channel/device as the detection root (same rule as the room-enum branch).
        const channelId = getChannelId(id, devicesObject);
        if (channelId) {
            if (!list.includes(channelId)) {
                const deviceId = getDeviceId(id, devicesObject);
                if (!deviceId || !list.includes(deviceId)) {
                    list.push(id);
                }
            }
        } else {
            list.push(id);
        }
    });

    const idsWithSmartName: string[] = [];
    // if a state has got a smart name directly assigned and neither itself nor its channel is in the list, add its id to the inspection list
    // and process it first
    keys.forEach(id => {
        const smartName = devicesObject[id] && getSmartNameFromObj(devicesObject[id], adapter.namespace);

        const objType = devicesObject[id].type;

        if (
            isValidSmartName(smartName, lang) &&
            devicesObject[id].common &&
            (objType === 'state' || objType === 'channel' || objType === 'device')
        ) {
            idsWithSmartName.push(id);
        }
    });

    /**
     * The room and the function of a control: those of the object itself, else those of its channel or device
     * (e.g. an alias state under a channel that carries the room assignment).
     *
     * @param id ID of the control's object
     */
    const placeOf = (id: string): { room?: ioBroker.EnumObject; functionality?: ioBroker.EnumObject } => {
        const ids = [id, getChannelId(id, devicesObject), getDeviceId(id, devicesObject)].filter(
            (i): i is string => !!i,
        );
        const find = (enums: ioBroker.EnumObject[]): ioBroker.EnumObject | undefined => {
            for (const i of ids) {
                const found = enums.find(e => e?.common?.members?.includes(i));
                if (found) {
                    return found;
                }
            }
            return undefined;
        };
        return { room: find(rooms), functionality: find(functionalities) };
    };

    // collect first all smart names and remove them from the auto-groups
    const detectedControls: IotExternalPatternControl[] = [];
    const detector = new ChannelDetector();

    const patterns = ChannelDetector.getPatterns();

    /**
     * A device of its own for a state with a smartName: the state is the required state of the pattern of
     * `smartType` (default: boolean → socket, number → dimmer).
     *
     * @param id ID of the state
     * @param smartName its smartName
     */
    const addNamedControl = (id: string, smartName: SmartNameObject): void => {
        const common = devicesObject[id].common;
        // try to convert the state to typeDetector format
        // "smartName": {
        //    "de": "Rote Lampe",
        //    "smartType": "LIGHT", // optional
        //    "byON": 80            // optional
        //  }
        if (!smartName.smartType) {
            // by default,
            // all booleans are sockets
            // all numbers are dimmer
            // string is not possible to control
            if (common.type === 'boolean' || common.type === 'mixed') {
                // we will write boolean
                smartName.smartType = 'socket';
            } else if (common.type === 'number') {
                smartName.smartType = 'dimmer';
            } else {
                smartName.smartType = 'socket';
            }
        }
        // try to simulate typeDetector format
        if (!patterns[smartName.smartType]) {
            return;
        }
        const control: IotExternalPatternControl = JSON.parse(JSON.stringify(patterns[smartName.smartType]));
        // find first required
        const state = control.states.find(state => state.required);
        if (!state) {
            return;
        }
        state.id = id;
        // process control
        // remove all unassigned control register
        control.states = control.states.filter(s => s.id);

        // take all smartNames if any
        control.states.forEach(s => {
            s.smartName = getSmartNameFromObj(devicesObject[s.id], adapter.namespace);
            s.common = {
                min: devicesObject[s.id]?.common?.min,
                max: devicesObject[s.id]?.common?.max,
                type: devicesObject[s.id]?.common?.type,
                states: devicesObject[s.id]?.common?.states,
                unit: devicesObject[s.id]?.common?.unit,
                role: devicesObject[s.id]?.common?.role,
                name: devicesObject[s.id]?.common?.name,
                icon: devicesObject[s.id]?.common?.icon,
                color: devicesObject[s.id]?.common?.color,
            };
        });

        devicesObject[id].common.smartName = smartName;

        control.object = {
            id,
            type: devicesObject[id].type,
            common: devicesObject[id].common,
            autoDetected: false,
            toggle: smartName?.toggle,
        };

        // remove id from the groups
        let pos = list.indexOf(id);
        if (pos !== -1) {
            list.splice(pos, 1);
        }
        const channelId = getChannelId(id, devicesObject);
        if (channelId) {
            pos = list.indexOf(channelId);
            if (pos !== -1) {
                list.splice(pos, 1);
            }
        }

        const name = smartName[lang] || smartName.en || smartName.de;
        control.groupNames = name?.split(',').map(n => n.trim()) || [];

        const { room, functionality } = placeOf(id);
        control.room = room ? { id: room._id, common: room.common } : undefined;
        control.functionality = functionality ? { id: functionality._id, common: functionality.common } : undefined;

        detectedControls.push(control);
    };

    // A smartName without a smartType on a state of a channel or device that is detected anyway only names the
    // detected device (e.g. a name for an alias light written on one of its states). As a device of its own, the
    // state would take the place of the whole channel: the switch next to the level would be lost, and so would
    // the type of the device.
    const namingStates: string[] = [];
    // A channel or device has no value, so it cannot be the state of a control. Its smartName names what is detected
    // in it.
    const namingParents: string[] = [];
    // process states with defined smartName
    for (const id of idsWithSmartName) {
        const smartName = getSmartNameFromObj(devicesObject[id], adapter.namespace) as SmartNameObject;
        if (devicesObject[id].type !== 'state') {
            if (!list.includes(id)) {
                list.push(id);
            }
            namingParents.push(id);
            continue;
        }
        if (!smartName.smartType && devicesObject[id].type === 'state') {
            const channelId = getChannelId(id, devicesObject);
            const deviceId = getDeviceId(id, devicesObject);
            if (
                list.includes(id) ||
                (channelId && channelId !== id && list.includes(channelId)) ||
                (deviceId && list.includes(deviceId))
            ) {
                namingStates.push(id);
                continue;
            }
        }
        addNamedControl(id, smartName);
    }

    // initialize iobroker type detector
    const usedIds: string[] = [];
    const ignoreIndicators = ['UNREACH_STICKY']; // Ignore indicators by name
    const excludedTypes = [Types.info];
    const detectOptions: DetectOptions = {
        objects: devicesObject,
        _keysOptional: keys,
        _usedIdsOptional: usedIds,
        ignoreIndicators,
        excludedTypes,
        id: '', // this will be set for each id in the list
    };

    // go other the list of IDs to inspect and collect the detected controls
    list.forEach(id => {
        detectOptions.id = id;
        const detected = detector.detect(detectOptions);
        detected?.forEach(control => {
            const iotControl = control as unknown as IotExternalPatternControl;

            // if any detected state has an ID, we can use this control
            if (iotControl.states.find(state => state.id)) {
                // remove all unassigned control register
                iotControl.states = iotControl.states.filter(s => s.id);

                // take all smartNames if any
                iotControl.states.forEach(s => {
                    s.smartName = getSmartNameFromObj(devicesObject[s.id], adapter.namespace);
                    s.common = {
                        min: devicesObject[s.id]?.common?.min,
                        max: devicesObject[s.id]?.common?.max,
                        type: devicesObject[s.id]?.common?.type,
                        states: devicesObject[s.id]?.common?.states,
                        unit: devicesObject[s.id]?.common?.unit,
                        role: devicesObject[s.id]?.common?.role,
                        name: devicesObject[s.id]?.common?.name,
                        icon: devicesObject[s.id]?.common?.icon,
                        color: devicesObject[s.id]?.common?.color,
                    };
                });

                // For alias devices the state name is often generic (e.g. "SET"); prefer the name of the
                // immediate enclosing alias channel/device (cf. ioBroker.iot getObjectName on the channel/
                // device object). Falls back to the state's own name below.
                const aliasParent = id.startsWith('alias.') ? devicesObject[parentOf(id)] : undefined;
                const aliasParentName =
                    aliasParent && (aliasParent.type === 'channel' || aliasParent.type === 'device')
                        ? aliasParent.common?.name
                        : undefined;
                const { room, functionality } = placeOf(id);

                const smartName = getSmartNameFromObj(devicesObject[id], adapter.namespace);
                iotControl.object = {
                    id,
                    type: devicesObject[id].type,
                    common: {
                        min: devicesObject[id].common?.min,
                        max: devicesObject[id].common?.max,
                        type: devicesObject[id].common?.type,
                        states: devicesObject[id].common?.states,
                        role: devicesObject[id].common?.role,
                        name: aliasParentName || devicesObject[id].common?.name,
                        icon: devicesObject[id].common?.icon,
                        color: devicesObject[id].common?.color,
                        smartName,
                    } as ioBroker.StateCommon,
                    autoDetected: true,
                    toggle: smartName && typeof smartName === 'object' ? smartName.toggle : undefined,
                };

                iotControl.room = room
                    ? {
                          id: room._id,
                          common: room.common,
                      }
                    : undefined;

                iotControl.functionality = functionality
                    ? {
                          id: functionality._id,
                          common: functionality.common,
                      }
                    : undefined;

                detectedControls.push(iotControl);
            }
        });
    });

    for (const id of namingParents) {
        const smartName = getSmartNameFromObj(devicesObject[id], adapter.namespace) as SmartNameObject;
        const found = detectedControls.filter(c => c.object?.autoDetected && c.object.id === id);
        // several devices can be detected in one channel: prefer the one of the configured type
        const control = found.find(c => c.type === smartName.smartType) || found[0];
        const name = smartName[lang] || smartName.en || smartName.de;
        if (control && name) {
            control.groupNames = name.split(',').map(n => n.trim());
        }
    }

    for (const id of namingStates) {
        const smartName = getSmartNameFromObj(devicesObject[id], adapter.namespace) as SmartNameObject;
        const control = detectedControls.find(c => c.object?.autoDetected && c.states.some(s => s.id === id));
        if (!control) {
            // the detector did not take the state into any device: it stays a device of its own
            addNamedControl(id, smartName);
            continue;
        }
        const name = smartName[lang] || smartName.en || smartName.de;
        if (name && !control.groupNames?.length) {
            control.groupNames = name.split(',').map(n => n.trim());
        }
    }

    return detectedControls;
}

type RoomName = string;
type FunctionalityName = string;
type ControlType =
    | 'power'
    | 'dimmer'
    | 'blindPosition'
    | 'stop'
    | 'openedClosed'
    | 'alarm'
    | 'presence'
    | 'mode'
    | 'actualMode'
    | 'color'
    | 'colorRed'
    | 'colorGreen'
    | 'colorBlue'
    | 'colorWhite'
    | 'colorTemperature'
    | 'openClose' // Gate
    | 'open'
    | 'close'
    | 'fanSpeed'
    | 'fillLevel'
    | 'boostMode'
    | 'swingPosition'
    | 'saturation'
    | 'swingOnOff'
    | 'actualTemperature'
    | 'humidity'
    | 'illuminance'
    | 'level'
    | 'volume'
    | 'targetTemperature'
    | 'lock'
    | 'valve';
type ControlInDevice = {
    stateId: string;
    controlType: ControlType;
    ioBrokerValueType: ioBroker.CommonType;
    writable: boolean;
    readable: boolean;
    min?: number;
    max?: number;
    unit?: string;
    states?: { [value: string]: string };
    role?: string;
};
export interface Device {
    deviceName: string | ioBroker.StringOrTranslated | undefined;
    deviceType: Types;
    friendlyDeviceNames: string[];
    room?: RoomName;
    functionality?: FunctionalityName;
    controls: { [controlType: string]: ControlInDevice };
}
export interface Room {
    roomName: RoomName;
    devicesInRoom: Device[];
}
export interface Functionality {
    functionalityName: FunctionalityName;
    devicesInFunctionality: Device[];
}

function getName(name: ioBroker.StringOrTranslated | undefined, lang: ioBroker.Languages, id: string): string {
    if (typeof name === 'string') {
        return name;
    }
    if (name) {
        return name[lang] || name.en || Object.values(name)[0] || id.split('.').pop() || 'Unnamed';
    }
    return id?.split('.').pop() || 'Unnamed';
}

function getControlType(device: IotExternalPatternControl, state: IotExternalDetectorState): ControlType {
    let smartType: ControlType | undefined;
    // Try to guess from Device Type
    if (device.type === Types.airCondition) {
        if (state.name === 'SET') {
            // set temperature
            smartType = 'targetTemperature';
        } else if (state.name === 'ACTUAL') {
            smartType = 'actualTemperature';
        } else if (state.name === 'SPEED') {
            smartType = 'fanSpeed';
        } else if (state.name === 'POWER') {
            smartType = 'power';
        } else if (state.name === 'HUMIDITY') {
            smartType = 'humidity';
        } else if (state.name === 'BOOST') {
            smartType = 'boostMode';
        } else if (state.name === 'SWING') {
            if (state.common.type === 'boolean') {
                smartType = 'swingOnOff';
            } else if (state.common.type === 'number') {
                smartType = 'swingPosition';
            }
        }
    } else if (device.type === Types.blind) {
        if (state.name === 'SET') {
            smartType = 'blindPosition';
        } else if (state.name === 'STOP') {
            smartType = 'stop';
        } else if (state.name === 'OPEN') {
            smartType = 'open';
        } else if (state.name === 'CLOSE') {
            smartType = 'close';
        }
    } else if (device.type === Types.cie) {
        if (state.name === 'CIE') {
            // set temperature
            smartType = 'color';
        } else if (state.name === 'DIMMER' || state.name === 'BRIGHTNESS') {
            smartType = 'dimmer';
        } else if (state.name === 'TEMPERATURE') {
            smartType = 'colorTemperature';
        } else if (state.name === 'ON') {
            smartType = 'power';
        }
    } else if (device.type === Types.ct) {
        if (state.name === 'DIMMER' || state.name === 'BRIGHTNESS') {
            smartType = 'dimmer';
        } else if (state.name === 'TEMPERATURE') {
            smartType = 'colorTemperature';
        } else if (state.name === 'ON') {
            smartType = 'power';
        }
    } else if (device.type === Types.dimmer) {
        if (state.name === 'SET') {
            smartType = 'dimmer';
        } else if (state.name === 'ON') {
            smartType = 'power';
        }
    } else if (device.type === Types.door) {
        if (state.name === 'ACTUAL') {
            smartType = 'openedClosed';
        }
    } else if (device.type === Types.fireAlarm) {
        if (state.name === 'ACTUAL') {
            smartType = 'alarm';
        }
    } else if (device.type === Types.floodAlarm) {
        if (state.name === 'ACTUAL') {
            smartType = 'alarm';
        }
    } else if (device.type === Types.gate) {
        if (state.name === 'SET') {
            smartType = 'openClose';
        } else if (state.name === 'STOP') {
            smartType = 'stop';
        }
    } else if (device.type === Types.hue) {
        if (state.name === 'HUE') {
            smartType = 'color';
        } else if (state.name === 'DIMMER' || state.name === 'BRIGHTNESS') {
            smartType = 'dimmer';
        } else if (state.name === 'TEMPERATURE') {
            smartType = 'colorTemperature';
        } else if (state.name === 'SATURATION') {
            smartType = 'saturation';
        } else if (state.name === 'ON') {
            smartType = 'power';
        }
    } else if (device.type === Types.humidity) {
        if (state.name === 'ACTUAL') {
            smartType = 'humidity';
        }
    } else if (device.type === Types.illuminance) {
        if (state.name === 'ACTUAL') {
            smartType = 'illuminance';
        }
    } else if (device.type === Types.slider) {
        if (state.name === 'SET') {
            smartType = 'level';
        }
    } else if (device.type === Types.light) {
        if (state.name === 'SET') {
            smartType = 'power';
        }
    } else if (device.type === Types.lock) {
        if (state.name === 'SET') {
            smartType = 'lock';
        } else if (state.name === 'OPEN') {
            smartType = 'open';
        }
    } else if (device.type === Types.motion) {
        if (state.name === 'ACTUAL') {
            smartType = 'alarm';
        }
    } else if (device.type === Types.presence) {
        if (state.name === 'ACTUAL') {
            smartType = 'presence';
        }
    } else if (device.type === Types.modeSelect) {
        if (state.name === 'SET') {
            smartType = 'mode';
        } else if (state.name === 'ACTUAL') {
            smartType = 'actualMode';
        }
    } else if (device.type === Types.rgb) {
        if (state.name === 'RED') {
            smartType = 'colorRed';
        } else if (state.name === 'BLUE') {
            smartType = 'colorBlue';
        } else if (state.name === 'GREEN') {
            smartType = 'colorGreen';
        } else if (state.name === 'WHITE') {
            smartType = 'colorWhite';
        } else if (state.name === 'DIMMER' || state.name === 'BRIGHTNESS') {
            smartType = 'dimmer';
        } else if (state.name === 'TEMPERATURE') {
            smartType = 'colorTemperature';
        } else if (state.name === 'ON') {
            smartType = 'power';
        }
    } else if (device.type === Types.rgbSingle) {
        if (state.name === 'RGB') {
            smartType = 'color';
        } else if (state.name === 'DIMMER' || state.name === 'BRIGHTNESS') {
            smartType = 'dimmer';
        } else if (state.name === 'TEMPERATURE') {
            smartType = 'colorTemperature';
        } else if (state.name === 'ON') {
            smartType = 'power';
        }
    } else if (device.type === Types.rgbwSingle) {
        if (state.name === 'RGBW') {
            smartType = 'color';
        } else if (state.name === 'DIMMER' || state.name === 'BRIGHTNESS') {
            smartType = 'dimmer';
        } else if (state.name === 'TEMPERATURE') {
            smartType = 'colorTemperature';
        } else if (state.name === 'ON') {
            smartType = 'power';
        }
    } else if (device.type === Types.socket) {
        if (state.name === 'SET') {
            smartType = 'power';
        }
    } else if (device.type === Types.temperature) {
        if (state.name === 'ACTUAL') {
            smartType = 'actualTemperature';
        }
    } else if (device.type === Types.thermostat) {
        if (state.name === 'ACTUAL') {
            smartType = 'actualTemperature';
        } else if (state.name === 'SET') {
            smartType = 'targetTemperature';
        } else if (state.name === 'HUMIDITY') {
            smartType = 'humidity';
        } else if (state.name === 'BOOST') {
            smartType = 'boostMode';
        } else if (state.name === 'POWER') {
            smartType = 'power';
        }
    } else if (device.type === Types.vacuumCleaner) {
        if (state.name === 'POWER') {
            smartType = 'power';
        }
    } else if (device.type === Types.volume) {
        if (state.name === 'SET') {
            smartType = 'volume';
        }
    } else if (device.type === Types.volumeGroup) {
        if (state.name === 'SET') {
            smartType = 'volume';
        }
    } else if (device.type === Types.window) {
        if (state.name === 'ACTUAL') {
            smartType = 'openedClosed';
        }
    } else if (device.type === Types.windowTilt) {
        if (state.name === 'ACTUAL') {
            smartType = 'openedClosed';
        }
    } else if (device.type === Types.fillLevel) {
        if (state.name === 'ACTUAL') {
            smartType = 'fillLevel';
        }
    }

    return smartType || (state.name as ControlType);
}

/**
 * Build an AI-friendly structure of rooms -> devices -> named controls.
 *
 * @param adapter The adapter instance
 * @param lang language
 * @param options read options (ACL user)
 */
export async function getAiFriendlyStructure(
    adapter: ioBroker.Adapter,
    lang: ioBroker.Languages,
    options?: ReadOptions,
): Promise<Room[]> {
    const devices = await controls(adapter, lang, options);
    // Reformat the data
    const rooms: Room[] = [];

    devices.forEach(device => {
        let roomName: string;
        let roomObj: Room;

        if (!device.room) {
            // Create "No room" object
            const rObj = rooms.find(r => r.roomName === 'No room');
            if (rObj) {
                roomObj = rObj;
            } else {
                roomObj = {
                    roomName: 'No room',
                    devicesInRoom: [],
                };
                rooms.push(roomObj);
            }
            roomName = 'No room';
        } else {
            roomName = getName(device.room.common.name, lang, device.room.id);
            const rObj = rooms.find(r => r.roomName === roomName);
            if (rObj) {
                roomObj = rObj;
            } else {
                roomObj = {
                    roomName,
                    devicesInRoom: [],
                };
                rooms.push(roomObj);
            }
        }
        const functionName = device.functionality
            ? getName(device.functionality.common.name, lang, device.functionality.id)
            : undefined;

        const dev: Device = {
            deviceName: getName(device.object?.common?.name, lang, device.object?.id || ''),
            deviceType: device.type,
            friendlyDeviceNames: device.groupNames,
            controls: {},
        };
        if (roomName) {
            dev.room = roomName;
        }
        if (functionName) {
            dev.functionality = functionName;
        }
        // Fill controls
        device.states.forEach(state => {
            const control: ControlInDevice = {
                stateId: state.id,
                controlType: state.id === device.object?.id ? 'power' : (state.role as ControlType) || 'power',
                role: state.defaultRole,
                writable: state.write !== false,
                readable: state.read !== false,
                unit: state.common?.unit || state.defaultUnit,
                min: typeof state.min === 'number' ? state.min : undefined,
                max: typeof state.max === 'number' ? state.max : undefined,
                ioBrokerValueType: state.common?.type || 'boolean',
            };
            let smartType: ControlType | undefined = (state.smartName as SmartNameObject)?.smartType as
                | ControlType
                | undefined;
            if (!smartType) {
                // Try to guess from Device Type
                smartType = getControlType(device, state);
            }

            if (smartType) {
                dev.controls[smartType] = control;
            }
        });

        roomObj.devicesInRoom.push(dev);
    });

    return rooms;
}
