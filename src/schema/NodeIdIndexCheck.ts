import { DatabaseRegistry } from '@/connection/DatabaseRegistry';
import { DrivineLogger } from '@/logger';
import type { FragmentModel } from '@/model/FragmentModel';
import type { GraphViewModel } from '@/model/GraphViewModel';
import type { TargetModel } from '@/model/RelationshipModel';
import type { SchemaItem } from '@/schema/SchemaGrammar';
import type { EnsureResult, IndexSpec, UniquenessConstraintSpec } from '@/schema/SchemaSpecs';

/** A range index or a uniqueness constraint an engine lists, of the kind a lookup by a @NodeId may read. */
export type ListedItem = Pick<SchemaItem, 'label' | 'properties'> & { kind: 'RANGE' | 'UNIQUE' };

/**
 * Warns, once per fragment and database, of a fragment whose @NodeId no index serves under any of its labels: each save
 * and each load by id then reads every node of the label (#800, drivine4j#828). With the range index a fragment read
 * into a SchemaCatalog is given by default, this is the case where that default is off or never applied.
 *
 * Nothing here reads the store while a fragment is used, nor throws: a check that fails is passed over, and the save or
 * load goes on. What serves an id is what SchemaManager's `enforce` (or `recreateAll`) listed of each database
 * (`listed`), after it applied the catalogs, kept current by each ensure after it (`ensured`). A fragment used before an
 * enforce is checked when it runs, and one first used after it against what it listed, each only on the databases where
 * it belongs: those it is `used` on (#858), and those whose catalogs name its labels (`catalogued`, drivine4j#848).
 * Where no SchemaManager with a catalog has been built, nothing applies one; as one may yet be, as an application
 * starts, a fragment is warned of only if none has been UNMANAGED_DELAY_MILLIS after its first use, and no index or
 * constraint ensured by hand by then serves its id (`ensured`, drivine4j#886).
 *
 * The warning is logged at WARN, which DrivineLogger prints where DRIVINE_LOG_LEVEL is WARN or lower.
 */
export class NodeIdIndexCheck {
    /** How long after a fragment's first use, with no SchemaManager built, it is warned of. */
    static readonly UNMANAGED_DELAY_MILLIS = 30_000;

    private static readonly logger = new DrivineLogger(NodeIdIndexCheck.name);

    /** The fragments with a @NodeId admitted so far, by class, for `listed` to check. */
    private static readonly admitted = new Map<Function, FragmentModel>();

    /** What serves an id on each database an enforce listed: its range indexes and constraints over one property. */
    private static readonly served = new Map<string, Set<string>>();

    /**
     * What serves an id that was ensured on a database no enforce has listed: with no SchemaManager, the index the warning
     * names, ensured by hand, serves the fragment, which `unmanaged` then doesn't warn of (drivine4j#886).
     */
    private static readonly ensuredUnlisted = new Map<string, Set<string>>();

    /** The fragments warned of, by database ('' for none: no SchemaManager), each once. */
    private static readonly warned = new Map<string, Set<Function>>();

    /** Whether a SchemaManager with a catalog has been built, which applies catalogs and lists what serves an id. */
    private static managedSince = false;

    /**
     * The labels the catalogs a SchemaManager applies declare items of, or were read from, by database, given before its
     * enforce lists any: a fragment whose labels some catalog names is checked on the databases where one does, as it
     * belongs there, and on those it is `used` on, and is not warned of on another (drivine4j#848, #858). A fragment no
     * catalog names is checked on every database listed.
     */
    private static cataloguedLabels = new Map<string, Set<string>>();

    /**
     * The fragments used on each database, by `used`, which belong there whatever the catalogs name: a fragment saved to
     * a database no catalog names it on scans the label there all the same (#858).
     */
    private static readonly usedOn = new Map<string, Set<Function>>();

    /** The databases each class, a fragment or a view, was `used` on under a generation: the check each use makes. */
    private static seenOn = new WeakMap<Function, { generation: number; databases: Set<string> }>();

    /** What `reset` last set: a timer set under another does nothing. */
    private static generation = 0;

    /** A SchemaManager with a catalog was built: fragments are checked against what its enforce lists. */
    static managed(): void {
        this.managedSince = true;
    }

    /** Checks a newly built model once per class: against each database an enforce listed, or, with no manager, later. */
    static admit(model: FragmentModel): void {
        this.guarded(() => {
            if (!model.nodeIdProperty || this.admitted.has(model.type)) {
                return;
            }
            this.admitted.set(model.type, model);
            this.served.forEach((serving, database) => this.check(database, model, serving));
            if (!this.managedSince) {
                this.unmanagedLater(model.type, this.generation);
            }
        });
    }

    /**
     * What an enforce found on `database`, `items` its range indexes and uniqueness constraints: each fragment admitted so
     * far is checked against it. An item serves a property where it is over that property alone, or, on an engine that
     * lists a label's range properties as one item (`rangesPerProperty`, FalkorDB), where it is among them.
     */
    static listed(database: string, items: ListedItem[], rangesPerProperty: boolean = false): void {
        this.guarded(() => {
            const serving = new Set(
                items.flatMap((item) =>
                    item.properties.length === 1 || (rangesPerProperty && item.kind === 'RANGE')
                        ? item.properties.map((property) => key(item.label, property))
                        : []
                )
            );
            this.served.set(database, serving);
            this.admitted.forEach((model) => this.check(database, model, serving));
        });
    }

    /** What the catalogs on each database name, as `cataloguedLabels` keeps it: given by SchemaManager before it lists. */
    static catalogued(labels: Map<string, Iterable<string>>): void {
        this.cataloguedLabels = new Map([...labels].map(([database, named]) => [database, new Set(named)]));
    }

    /** `labels` are named on `database` too, by a catalog SchemaManager's `ensure` gave after the enforce. */
    static cataloguedToo(database: string, labels: Iterable<string>): void {
        this.cataloguedLabels.set(database, new Set([...(this.cataloguedLabels.get(database) ?? []), ...labels]));
    }

    /** Whether an enforce has listed `database`, whose listing a runtime ensure is to keep current. */
    static listedOn(database: string): boolean {
        return this.served.has(database);
    }

    /**
     * `spec` was ensured or recreated on `database` with `result`, outside a SchemaManager: an id it serves is served from
     * then on, so a fragment first used after it isn't warned of, on a database an enforce listed or, with no enforce, by
     * `unmanaged` (drivine4j#886). Nothing is read of the store. `database` is a manager's, which may be 'default': it is
     * taken as the database it names, as `listed` is given each under its registered name.
     */
    static ensured(database: string, spec: IndexSpec | UniquenessConstraintSpec, result: EnsureResult<any>): void {
        if (!['CREATED', 'ALREADY_MATCHING', 'RECREATED'].includes(result.status)) {
            return;
        }
        if ((spec.kind !== 'RANGE' && spec.kind !== 'UNIQUE') || spec.ignoreCase || spec.properties.length !== 1) {
            return;
        }
        const name = DatabaseRegistry.getInstance().connectionProvider(database)?.name ?? database;
        const item = key(spec.label, spec.properties[0]);
        const listing = this.served.get(name);
        if (listing) {
            listing.add(item);
        } else {
            this.ensuredUnlisted.set(name, (this.ensuredUnlisted.get(name) ?? new Set()).add(item));
        }
    }

    /**
     * Warns of `type`, admitted under `generation`, where no SchemaManager has been built since, unless an index or a
     * constraint ensured by hand on some database serves its id: what the warning would advise.
     */
    static unmanaged(type: Function, generation: number = this.generation): void {
        this.guarded(() => {
            const model = this.admitted.get(type);
            if (!model || this.managedSince || generation !== this.generation) {
                return;
            }
            const property = model.nodeIdProperty!;
            const servedByHand = [...this.ensuredUnlisted.values()].some((items) =>
                model.labels.some((label) => items.has(key(label, property)))
            );
            if (!servedByHand) {
                this.warn('', model);
            }
        });
    }

    /** Forgets everything, for tests: each class is admitted again at its next build. */
    static reset(): void {
        this.generation++;
        this.admitted.clear();
        this.served.clear();
        this.ensuredUnlisted.clear();
        this.usedOn.clear();
        this.seenOn = new WeakMap();
        this.warned.clear();
        this.cataloguedLabels = new Map();
        this.managedSince = false;
    }

    /**
     * `target`, a fragment or a view, is saved, loaded, counted, searched or deleted through a manager on `database`, or
     * a fragment is related or grouped there: each fragment it reads or writes belongs on the database, by the name it is
     * registered under (#858), and is checked there now if an enforce has listed it, or when one does. After the first
     * use on a database, a use costs a lookup in a set.
     */
    static used(database: string, target: TargetModel): void {
        const type = target.model.type;
        const seen = this.seenOn.get(type);
        if (seen?.generation === this.generation && seen.databases.has(database)) {
            return;
        }
        const databases = seen?.generation === this.generation ? seen.databases : new Set<string>();
        this.seenOn.set(type, { generation: this.generation, databases });
        // Once, even where the check fails: a use never pays for it again.
        databases.add(database);
        this.guarded(() => {
            const name = DatabaseRegistry.getInstance().connectionProvider(database)?.name ?? database;
            for (const model of fragmentsOf(target)) {
                if (!model.nodeIdProperty) {
                    continue;
                }
                this.admit(model);
                this.usedOn.set(name, (this.usedOn.get(name) ?? new Set()).add(model.type));
                const serving = this.served.get(name);
                if (serving) {
                    this.check(name, model, serving);
                }
            }
        });
    }

    /** Warns of `type` after UNMANAGED_DELAY_MILLIS if no SchemaManager has been built by then, and nothing was reset. */
    private static unmanagedLater(type: Function, generation: number): void {
        const timer = setTimeout(() => this.unmanaged(type, generation), this.UNMANAGED_DELAY_MILLIS);
        // Never what keeps a process alive.
        (timer as { unref?: () => void }).unref?.();
    }

    /**
     * Whether `model` is checked on `database`: it was `used` there, or no catalog names its labels, or one on `database`
     * does. The union keeps each warning the catalogs give, and adds the databases a fragment is used on, where its saves
     * scan the label all the same.
     */
    private static belongs(database: string, model: FragmentModel): boolean {
        if (this.usedOn.get(database)?.has(model.type)) {
            return true;
        }
        const named = [...this.cataloguedLabels.values()];
        if (!model.labels.some((label) => named.some((it) => it.has(label)))) {
            return true;
        }
        return model.labels.some((label) => this.cataloguedLabels.get(database)?.has(label));
    }

    /**
     * Warns of `model` where no index `serving` is over its @NodeId under any of its labels: a save and a load by id match
     * every label of the fragment, so an index under any of them answers it.
     */
    private static check(database: string, model: FragmentModel, serving: Set<string>): void {
        const property = model.nodeIdProperty!;
        if (!this.belongs(database, model)) {
            return;
        }
        if (!model.labels.some((label) => serving.has(key(label, property)))) {
            this.warn(database, model);
        }
    }

    private static warn(database: string, model: FragmentModel): void {
        const label = model.labels[0];
        const property = model.nodeIdProperty;
        if (!label || !property) {
            return;
        }
        const warned = this.warned.get(database) ?? new Set<Function>();
        this.warned.set(database, warned);
        if (warned.has(model.type)) {
            return;
        }
        warned.add(model.type);
        const fragment = model.type.name;
        this.logger.warn(
            `@NodeId '${property}' of ${fragment} has no index under :${label}, so each save scans every :${label} node. ` +
                `Its default index is off (@NodeFragment({ nodeIdIndex: false }) / indexNodeIds: false, or ${fragment} ` +
                `isn't in a SchemaCatalog): declare @RangeIndex or @Unique on it, or ` +
                `indexes.ensure(rangeIndex('${label}', '${property}')).` +
                // Where there is more than one database, the one it is said of.
                (database && (this.cataloguedLabels.size > 1 || this.served.size > 1)
                    ? ` On database '${database}'.`
                    : '')
        );
    }

    /** Runs `check`, passing over anything it throws: a warning must never fail the save or load it is made in. */
    private static guarded(check: () => void): void {
        try {
            check();
        } catch (e) {
            this.logger.debug(`The check for an unindexed @NodeId could not be made: ${e}`);
        }
    }
}

/**
 * The fragments `target` reads and writes: itself if a fragment; a view's root and the fragments its relationships and
 * paths lead to, views nested in it too.
 */
function fragmentsOf(target: TargetModel): FragmentModel[] {
    const found = new Set<FragmentModel>();
    const views = new Set<GraphViewModel>();
    const visit = (it: TargetModel): void => {
        if (it.kind === 'NODE_FRAGMENT') {
            found.add(it.model);
            return;
        }
        if (views.has(it.model)) {
            return;
        }
        views.add(it.model);
        found.add(it.model.root);
        for (const rel of it.model.relationships) {
            visit(rel.related.kind === 'RELATIONSHIP_FRAGMENT' ? rel.related.model.target : rel.related);
        }
        it.model.paths.forEach((path) => found.add(path.target));
    };
    visit(target);
    return [...found];
}

function key(label: string, property: string): string {
    return JSON.stringify([label, property]);
}
