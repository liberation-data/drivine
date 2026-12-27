import { Integer } from 'neo4j-driver';
import { exactWhole } from '@/utils/Integers';
import { GraphResultMapper } from '@/mapper/GraphResultMapper';
import neo4j from "neo4j-driver";

export class Neo4jResultMapper extends GraphResultMapper {
    keys(record: any): string[] {
        return record.keys;
    }

    itemAtIndex(record: any, index: number): any {
        return record.get(index);
    }

    toNative(val: any): any {
        if (val == undefined) {
            return val;
        }
        if (val instanceof neo4j.types.Node) {
            return this.toNative(val.properties);
        }
        if (val instanceof neo4j.types.Relationship) {
            return this.toNative(val.properties);
        }
        if (val instanceof neo4j.types.Point) {
            return val;
        }
        if (neo4j.isInt(val)) {
            // A number where a JavaScript number holds it exactly, or else a bigint of its digits, as the SQL stores
            // give one past 2^53 (#735, #942): a node's id on Neo4j's block format, the default of a new 2026.11
            // database, is past 2^53. A bigint bound as a parameter is sent as an integer, so it can be given back.
            return exactWhole(<Integer>val);
        }
        if (Array.isArray(val)) {
            return val.map((a) => this.toNative(a));
        }
        if (this.isRecord(val)) {
            return this.toNative(this.recordToNative(val));
        }
        if (val instanceof neo4j.types.Date) {
            return val.toStandardDate();
        }
        if (val instanceof neo4j.types.DateTime) {
            return val.toStandardDate();
        }
        if (typeof val === 'object') {
            return this.mapObj(this.toNative.bind(this), val);
        }
        return val;
    }

    private recordToNative(rec: any): any {
        const out: Record<string, any> = {};
        rec.keys.forEach((key: string, index: number) => {
            out[key] = rec._fields[index];
        });
        return out;
    }

    private isRecord(obj: any): boolean {
        return typeof obj._fields !== 'undefined' && typeof obj.keys !== 'undefined';
    }

    private mapObj(fn: Function, obj: any): any {
        const out: Record<string, any> = {};
        Object.keys(obj).forEach((key) => {
            out[key] = fn(obj[key]);
        });
        return out;
    }
}
