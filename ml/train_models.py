import os
import numpy as np
import pandas as pd
import lightgbm as lgb
import onnxmltools
from onnxmltools.convert import convert_lightgbm
from onnxmltools.utils import save_model
from skl2onnx.common.data_types import FloatTensorType
from sklearn.metrics import mean_absolute_error, r2_score
from sklearn.model_selection import KFold, train_test_split

df = pd.read_csv("ml/data/training_telemetry.csv")

# ── Model A: Read Latency Saved Regressor (ms) ────────────────────────────────
# Note: Do NOT apply a 3-sigma filter on target_read_ms because the dataset contains
# many 0ms small-table probes alongside true 10-70ms large-table wins; clipping at 3*std
# would drop real large-table scan improvements! Only drop negative/NaN anomalies.
r_feats = [
    "planner_cost_delta",
    "table_pages",
    "n_live_tup",
    "buffer_hit_ratio",
    "avg_width",
    "n_distinct_ratio",
]
sub_a = df[r_feats + ["target_read_ms"]].copy().dropna()
sub_a = sub_a[(sub_a["target_read_ms"] >= 0) & (sub_a["planner_cost_delta"] >= 0)]

Xa = np.array(sub_a[r_feats].values, dtype=np.float32, order="C")
ya = np.array(sub_a["target_read_ms"].values, dtype=np.float32, order="C")
Xa_tr, Xa_vl, ya_tr, ya_vl = train_test_split(Xa, ya, test_size=0.2, random_state=42)

# Enforce monotone increase on planner_cost_delta (feature 0) so higher cost drops
# consistently predict equal or greater read latency savings.
ma_params = dict(
    objective="regression_l2",
    n_estimators=180,
    num_leaves=24,
    max_depth=6,
    min_child_samples=4,
    learning_rate=0.05,
    subsample=0.9,
    colsample_bytree=0.9,
    monotone_constraints=[1, 0, 0, 0, 0, 0],
    random_state=42,
    n_jobs=1,
    verbose=-1,
)
ma = lgb.LGBMRegressor(**ma_params)
ma.fit(Xa_tr, ya_tr)
preds_a = np.maximum(0.0, ma.predict(Xa_vl))
print(
    f"Model A (n={len(sub_a)}) | Holdout R2: {r2_score(ya_vl, preds_a):.4f} | MAE: {mean_absolute_error(ya_vl, preds_a):.4f} ms"
)

# 5-fold CV check on Model A
kf = KFold(n_splits=5, shuffle=True, random_state=42)
cv_r2_a = []
for tr_i, vl_i in kf.split(Xa):
    m_cv = lgb.LGBMRegressor(**ma_params).fit(Xa[tr_i], ya[tr_i])
    cv_r2_a.append(r2_score(ya[vl_i], np.maximum(0.0, m_cv.predict(Xa[vl_i]))))
print(f"Model A 5-Fold CV Mean R2: {np.mean(cv_r2_a):.4f}")

# Refit final Model A on 100% of verified telemetry before ONNX export
ma_final = lgb.LGBMRegressor(**ma_params).fit(Xa, ya)

# ── Model B: Write Maintenance Penalty Regressor (ms / tuple) ─────────────────
w_feats = [
    "avg_width",
    "n_distinct_ratio",
    "abs_correlation",
    "type_category",
    "n_live_tup",
]
sub_b = df[w_feats + ["target_write_penalty_ms"]].copy().dropna()
sub_b = sub_b[sub_b["target_write_penalty_ms"] > 0]
p995_b = sub_b["target_write_penalty_ms"].quantile(0.995)
sub_b = sub_b[sub_b["target_write_penalty_ms"] <= p995_b]

Xb = np.array(sub_b[w_feats].values, dtype=np.float32, order="C")
yb = np.array(sub_b["target_write_penalty_ms"].values, dtype=np.float32, order="C")
Xb_tr, Xb_vl, yb_tr, yb_vl = train_test_split(Xb, yb, test_size=0.2, random_state=42)

mb_params = dict(
    objective="regression_l2",
    n_estimators=150,
    num_leaves=20,
    max_depth=5,
    min_child_samples=4,
    learning_rate=0.05,
    subsample=0.85,
    colsample_bytree=0.85,
    monotone_constraints=[1, 0, 0, 0, 0],
    random_state=42,
    n_jobs=1,
    verbose=-1,
)
mb = lgb.LGBMRegressor(**mb_params)
mb.fit(Xb_tr, yb_tr)
preds_b = np.maximum(0.001, mb.predict(Xb_vl))
print(
    f"Model B (n={len(sub_b)}) | Holdout R2: {r2_score(yb_vl, preds_b):.4f} | MAE: {mean_absolute_error(yb_vl, preds_b):.4f} ms/tuple"
)

# Type-invariance & monotonicity check
int_col = [4.0, 0.001, 0.9, 1.0, 50000.0]
uuid_col = [16.0, 0.990, 0.0, 4.0, 50000.0]
text_col = [80.0, 0.500, 0.0, 2.0, 50000.0]
test_X = np.array([int_col, uuid_col, text_col], dtype=np.float32, order="C")
mb_final = lgb.LGBMRegressor(**mb_params).fit(Xb, yb)
test_preds = mb_final.predict(test_X)
print(f"INT   (4-byte)  write penalty: {test_preds[0]:.4f} ms/tuple")
print(f"UUID  (16-byte) write penalty: {test_preds[1]:.4f} ms/tuple")
print(f"TEXT  (80-byte) write penalty: {test_preds[2]:.4f} ms/tuple")
print(f"UUID vs INT multiplier: {test_preds[1] / max(test_preds[0], 0.0001):.2f}x")
print(f"TEXT vs INT multiplier: {test_preds[2] / max(test_preds[0], 0.0001):.2f}x")

# ── ONNX Export ───────────────────────────────────────────────────────────────
os.makedirs("server/models", exist_ok=True)
onx_a = convert_lightgbm(
    ma_final,
    initial_types=[("float_input", FloatTensorType([None, len(r_feats)]))],
    target_opset=13,
    zipmap=False,
)
save_model(onx_a, "server/models/read_regressor.onnx")
print("Exported server/models/read_regressor.onnx")

onx_b = convert_lightgbm(
    mb_final,
    initial_types=[("float_input", FloatTensorType([None, len(w_feats)]))],
    target_opset=13,
    zipmap=False,
)
save_model(onx_b, "server/models/write_regressor.onnx")
print("Exported server/models/write_regressor.onnx")
