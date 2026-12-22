import { QuerySpecification } from '@/query/QuerySpecification';
import { QueryLanguage, toPlatformDefault } from '@/query';

export class CursorSpecification<T> extends QuerySpecification<T> {
    batch: number = 100;

    batchSize(size: number): this {
        this.batch = size;
        return this;
    }

    finalizedCopy(language: QueryLanguage): CursorSpecification<T> {
        const copy = new CursorSpecification<T>()
            .withStatement(toPlatformDefault(language, this.statement))
            .batchSize(this.batch)
            .skip(this._skip)
            .limit(this._limit)
            .bind(this.parameters)
            .addPostProcessors(...this.postProcessors);
        // Kept so a SQLite connection refuses a cursor over a search it can't catch up (see SqliteConnection).
        copy._fullTextCatchUp = this._fullTextCatchUp;
        return Object.freeze(copy);
    }
}
