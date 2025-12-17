import "./App.css";
import { bitable, IRecord } from "@lark-base-open/js-sdk";
import { Button } from "@douyinfe/semi-ui";
import { BaseFormApi } from "@douyinfe/semi-foundation/lib/es/form/interface";
import { useState, useRef, useCallback } from "react";

const KEY_FIELD_NAME = "key";
type FetchResult = {
  records: IRecord[];
  fieldMap: Record<string, string>;
  translationFields: string[];
  keyFieldName: string;
};
type ReadyData = {
  readyRecords: IRecord[];
  readyFieldMap: Record<string, string>;
  readyTranslationFields: string[];
  readyKeyFieldName: string;
};
type DetectionResult = {
  duplicates: { key: string; count: number; rows: number[] }[];
  emptyKeyRows: number[];
  emptyTranslations: { fieldName: string; rows: number[] }[];
  hasIssues: boolean;
};

const getCellText = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => getCellText(item))
      .filter(Boolean)
      .join(", ");
  }
  if (typeof value === "object") {
    const maybeText = (value as { text?: unknown; value?: unknown }).text;
    if (typeof maybeText === "string") return maybeText;
    const maybeValue = (value as { value?: unknown }).value;
    if (typeof maybeValue === "string") return maybeValue;
  }
  return "";
};

const toFilename = (fieldName: string): string =>
  `${fieldName.replace(/[^a-zA-Z0-9-_]/g, "_")}-translation.json`;

const truncateString = (str: string, maxLength: number = 40): string => {
  if (str.length <= maxLength) return str;
  return `${str.substring(0, maxLength)}...`;
};

export default function App() {
  const [records, setRecords] = useState<IRecord[]>([]);
  const [exporting, setExporting] = useState(false);
  const [fieldIdByName, setFieldIdByName] = useState<Record<string, string>>(
    {}
  );
  const [translationFields, setTranslationFields] = useState<string[]>([]);
  const [keyFieldName, setKeyFieldName] = useState<string>(KEY_FIELD_NAME);
  const [duplicateKeys, setDuplicateKeys] = useState<
    { key: string; count: number; rows: number[] }[]
  >([]);
  const [emptyKeyRows, setEmptyKeyRows] = useState<number[]>([]);
  const [emptyTranslations, setEmptyTranslations] = useState<
    { fieldName: string; rows: number[] }[]
  >([]);
  const [checkingIssues, setCheckingIssues] = useState(false);
  const [detectionChecked, setDetectionChecked] = useState(false);
  const [detectionHasIssues, setDetectionHasIssues] = useState(false);
  const [confirmExportWithIssues, setConfirmExportWithIssues] = useState(false);
  const formApi = useRef<BaseFormApi>();

  const resolveSelection = useCallback(async () => {
    const formValues = formApi.current?.getValues() as
      | { table?: string }
      | undefined;
    const selection = await bitable.base.getSelection();
    const tableId = formValues?.table ?? selection.tableId;
    if (!tableId) {
      return undefined;
    }
    return {
      tableId,
      viewId: selection.tableId === tableId ? selection.viewId : undefined,
    };
  }, []);

  const fetchAllRecords = useCallback(async (): Promise<FetchResult> => {
    try {
      const selection = await resolveSelection();
      if (!selection?.tableId) {
        console.warn("No table selected, skip fetching records.");
        return {
          records: [],
          fieldMap: {},
          translationFields: [],
          keyFieldName: "",
        };
      }
      const { tableId, viewId } = selection;
      const table = await bitable.base.getTableById(tableId);
      const fieldMetaList = await table.getFieldMetaList();
      const fieldMap = fieldMetaList.reduce<Record<string, string>>(
        (acc, meta) => {
          acc[meta.name] = meta.id;
          return acc;
        },
        {}
      );
      setFieldIdByName(fieldMap);
      const resolvedKeyFieldName =
        fieldMetaList.find((meta) => meta.name === KEY_FIELD_NAME)?.name ||
        fieldMetaList[0]?.name ||
        "";
      const translationFieldNames = fieldMetaList
        .map((meta) => meta.name)
        .filter((name) => name && name !== resolvedKeyFieldName);
      setKeyFieldName(resolvedKeyFieldName);
      setTranslationFields(translationFieldNames);
      const allRecords: IRecord[] = [];
      let pageToken: string | undefined;
      do {
        const {
          records: pageRecords,
          hasMore,
          pageToken: nextPageToken,
        } = await table.getRecords({
          pageSize: 200,
          pageToken,
          viewId: viewId ?? undefined,
        });
        allRecords.push(...pageRecords);
        pageToken = hasMore ? nextPageToken : undefined;
      } while (pageToken);
      setRecords(allRecords);
      console.log("Current table records", allRecords);
      return {
        records: allRecords,
        fieldMap,
        translationFields: translationFieldNames,
        keyFieldName: resolvedKeyFieldName,
      };
    } catch (error) {
      console.error("Failed to fetch table records", error);
      return {
        records: [],
        fieldMap: {},
        translationFields: [],
        keyFieldName: "",
      };
    }
  }, [resolveSelection]);

  const ensureDataReady = useCallback(async (): Promise<ReadyData> => {
    if (records.length && Object.keys(fieldIdByName).length && keyFieldName) {
      return {
        readyRecords: records,
        readyFieldMap: fieldIdByName,
        readyTranslationFields: translationFields,
        readyKeyFieldName: keyFieldName,
      };
    }
    const result = await fetchAllRecords();
    return {
      readyRecords: result.records,
      readyFieldMap: result.fieldMap,
      readyTranslationFields: result.translationFields,
      readyKeyFieldName: result.keyFieldName,
    };
  }, [
    fetchAllRecords,
    fieldIdByName,
    keyFieldName,
    records,
    translationFields,
  ]);

  const computeDetection = useCallback(
    (
      readyRecords: IRecord[],
      readyFieldMap: Record<string, string>,
      readyTranslationFields: string[],
      readyKeyFieldName: string
    ): DetectionResult => {
      const keyFieldId = readyFieldMap[readyKeyFieldName];
      if (!readyRecords.length || !readyKeyFieldName || !keyFieldId) {
        return {
          duplicates: [],
          emptyKeyRows: [],
          emptyTranslations: [],
          hasIssues: false,
        };
      }

      const counter = new Map<string, { count: number; rows: number[] }>();
      const emptyMap = new Map<string, number[]>();
      readyTranslationFields.forEach((fieldName) => {
        emptyMap.set(fieldName, []);
      });
      const keyEmptyRows: number[] = [];

      readyRecords.forEach((record, index) => {
        const fields = (record as { fields?: Record<string, unknown> }).fields;
        const key = getCellText(fields?.[keyFieldId]);
        if (!key) {
          keyEmptyRows.push(index + 1);
          return;
        }

        const existed = counter.get(key) ?? { count: 0, rows: [] };
        existed.count += 1;
        existed.rows.push(index + 1);
        counter.set(key, existed);

        readyTranslationFields.forEach((fieldName) => {
          const fieldId = readyFieldMap[fieldName];
          const value = fieldId ? getCellText(fields?.[fieldId]) : "";
          if (!value) {
            const rows = emptyMap.get(fieldName);
            if (rows) rows.push(index + 1);
          }
        });
      });

      const duplicates = Array.from(counter.entries())
        .filter(([, info]) => info.count > 1)
        .map(([key, info]) => ({ key, count: info.count, rows: info.rows }))
        .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

      const emptyTranslationsResult = Array.from(emptyMap.entries())
        .filter(([, rows]) => rows.length > 0)
        .map(([fieldName, rows]) => ({ fieldName, rows }))
        .sort(
          (a, b) =>
            b.rows.length - a.rows.length ||
            a.fieldName.localeCompare(b.fieldName)
        );

      const hasIssues =
        duplicates.length > 0 ||
        keyEmptyRows.length > 0 ||
        emptyTranslationsResult.length > 0;

      return {
        duplicates,
        emptyKeyRows: keyEmptyRows,
        emptyTranslations: emptyTranslationsResult,
        hasIssues,
      };
    },
    []
  );

  const applyDetectionResult = useCallback(
    (result: DetectionResult, resetConfirm: boolean = true) => {
      setDuplicateKeys(result.duplicates);
      setEmptyKeyRows(result.emptyKeyRows);
      setEmptyTranslations(result.emptyTranslations);
      setDetectionHasIssues(result.hasIssues);
      setDetectionChecked(true);
      if (resetConfirm) {
        setConfirmExportWithIssues(false);
      } else {
        setConfirmExportWithIssues((prev) => (result.hasIssues ? prev : false));
      }
    },
    []
  );

  // const runDetection = useCallback(async () => {
  //   setCheckingIssues(true);
  //   try {
  //     const {
  //       readyRecords,
  //       readyFieldMap,
  //       readyTranslationFields,
  //       readyKeyFieldName,
  //     } = await ensureDataReady();

  //     if (!readyRecords.length) {
  //       console.warn("No records to check.");
  //       applyDetectionResult({
  //         duplicates: [],
  //         emptyKeyRows: [],
  //         emptyTranslations: [],
  //         hasIssues: false,
  //       });
  //       return;
  //     }
  //     const keyFieldId = readyFieldMap[readyKeyFieldName];
  //     if (!readyKeyFieldName || !keyFieldId) {
  //       console.warn("Cannot determine key field to check.");
  //       applyDetectionResult({
  //         duplicates: [],
  //         emptyKeyRows: [],
  //         emptyTranslations: [],
  //         hasIssues: true,
  //       });
  //       return;
  //     }

  //     const detection = computeDetection(
  //       readyRecords,
  //       readyFieldMap,
  //       readyTranslationFields,
  //       readyKeyFieldName
  //     );
  //     applyDetectionResult(detection);
  //   } finally {
  //     setCheckingIssues(false);
  //   }
  // }, [applyDetectionResult, computeDetection, ensureDataReady]);

  const exportTranslations = useCallback(async () => {
    setExporting(true);
    try {
      const {
        readyRecords,
        readyFieldMap,
        readyTranslationFields,
        readyKeyFieldName,
      } = await ensureDataReady();

      if (!readyRecords.length) {
        console.warn("No records to export translations.");
        applyDetectionResult(
          {
            duplicates: [],
            emptyKeyRows: [],
            emptyTranslations: [],
            hasIssues: true,
          },
          false
        );
        return;
      }
      const keyFieldId = readyFieldMap[readyKeyFieldName];
      if (!readyKeyFieldName || !keyFieldId) {
        console.warn("Cannot determine key field to export.");
        applyDetectionResult(
          {
            duplicates: [],
            emptyKeyRows: [],
            emptyTranslations: [],
            hasIssues: true,
          },
          false
        );
        return;
      }

      const detection = computeDetection(
        readyRecords,
        readyFieldMap,
        readyTranslationFields,
        readyKeyFieldName
      );
      applyDetectionResult(detection, false);
      if (detection.hasIssues && !confirmExportWithIssues) {
        console.warn("检测存在问题，请勾选确认后再导出。");
        return;
      }

      if (!readyTranslationFields.length) {
        console.warn("No translation fields detected.");
        return;
      }

      const translations = readyTranslationFields.reduce<
        Record<string, Record<string, string>>
      >((acc, fieldName) => {
        acc[fieldName] = {};
        return acc;
      }, {});

      readyRecords.forEach((record) => {
        const fields = (record as { fields?: Record<string, unknown> }).fields;
        const key = getCellText(fields?.[keyFieldId]);
        if (!key) return;
        readyTranslationFields.forEach((fieldName) => {
          const fieldId = readyFieldMap[fieldName];
          translations[fieldName][key] = fieldId
            ? getCellText(fields?.[fieldId])
            : "";
        });
      });

      readyTranslationFields.forEach((fieldName) => {
        const filename = toFilename(fieldName);
        const content = JSON.stringify(translations[fieldName], null, 2);
        const blob = new Blob([content], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        URL.revokeObjectURL(url);
      });
    } finally {
      setExporting(false);
    }
  }, [
    applyDetectionResult,
    computeDetection,
    confirmExportWithIssues,
    ensureDataReady,
  ]);

  return (
    <main className="main">
      {detectionChecked && (
        <div className="detection-section">
          <div className="detection-block">
            <div className="duplicates-title">重复 key 检测结果</div>
            {duplicateKeys.length ? (
              <ul className="duplicates-list">
                {duplicateKeys.map((item) => (
                  <li key={item.key} className="duplicate-item">
                    <div className="duplicate-header">
                      <span className="duplicate-key">
                        {truncateString(item.key)}
                      </span>
                      <span className="duplicate-count">x{item.count}</span>
                    </div>
                    <span className="duplicate-rows">
                      行: {item.rows.join(", ")}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="no-duplicates">未检测到重复 key</div>
            )}
          </div>
          <div className="detection-block">
            <div className="empty-title">Key 为空的行</div>
            {emptyKeyRows.length ? (
              <div className="empty-list single-line">
                <div className="empty-item">
                  <span className="empty-field">key</span>
                  <span className="empty-rows">
                    行: {emptyKeyRows.join(", ")}
                  </span>
                </div>
              </div>
            ) : (
              <div className="no-empty">未检测到 key 为空</div>
            )}
          </div>
          <div className="detection-block">
            <div className="empty-title">空值检测（key 非空行）</div>
            {emptyTranslations.length ? (
              <ul className="empty-list">
                {emptyTranslations.map((item) => (
                  <li key={item.fieldName} className="empty-item">
                    <span className="empty-field">{item.fieldName}</span>
                    <span className="empty-rows">
                      行: {item.rows.join(", ")}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="no-empty">未检测到空值</div>
            )}
          </div>
        </div>
      )}

      {detectionHasIssues && (
        <div>
          <label className="override-confirm">
            <input
              type="checkbox"
              checked={confirmExportWithIssues}
              onChange={(e) => setConfirmExportWithIssues(e.target.checked)}
            />
            <span>我已确认国际化配置存在问题，仍要导出</span>
          </label>
        </div>
      )}

      <div className="actions">
        <Button
          htmlType="button"
          onClick={exportTranslations}
          loading={exporting}
          disabled={
            exporting || (detectionHasIssues && !confirmExportWithIssues)
          }
        >
          导出国际化 JSON
        </Button>
        {/* <Button
          htmlType="button"
          onClick={runDetection}
          loading={checkingIssues}
        >
          检测
        </Button> */}
      </div>
    </main>
  );
}
