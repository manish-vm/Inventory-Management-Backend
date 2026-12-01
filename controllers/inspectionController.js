const InspectionFormResponse = require('../models/InspectionFormResponse');
const InspectorVerification = require('../models/InspectorVerification');
const InspectionScanLog = require('../models/InspectionScanLog');
const QRCode = require('../models/QRCode');
const Product = require('../models/Product');
const ProductItem = require('../models/ProductItem');
const StageMovementLog = require('../models/StageMovementLog');
const ProcessingStage = require('../models/ProcessingStage');
const ProductStage = require('../models/ProductStage');
const ManufacturingConfig = require('../models/ManufacturingConfig');
const Role = require('../models/Role');
const User = require('../models/User');
const mongoose = require('mongoose');
const {
  buildProductPayload,
  ensureProcessingStage,
  getStageByNumber,
  resolveProductContext
} = require('../services/inspectionService');
const {
  getInspectionClassification,
  normalizeReportText,
  reportIdFor,
  toKey
} = require('../utils/reportClassification');
const { getDealerUserIds, tenantDealerFilter } = require('../utils/tenantScope');

const todayRange = () => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start, end };
};

const getEmployeeName = (user) => user?.name || user?.username || user?.email || 'Employee';
const isRoleScopedWorker = (user) => ['employee', 'inspector'].includes(user?.role);

const scopedInspectionResponseQuery = async (user, base = {}) => {
  if (user?.role === 'superadmin') return { ...base };
  if (user?.role === 'employee') return { ...base, employee: user._id };

  const dealerUserIds = await getDealerUserIds(user, User);
  if (!dealerUserIds) return { ...base, _id: null };
  return { ...base, employee: { $in: dealerUserIds } };
};

const scopedVerificationQuery = async (user, base = {}) => {
  if (user?.role === 'superadmin') return { ...base };
  const dealerUserIds = await getDealerUserIds(user, User);

  if (user?.role === 'inspector') return { ...base, inspectorId: user._id };
  if (!dealerUserIds) return { ...base, _id: null };

  return {
    ...base,
    $or: [
      { tenantId: user.dealerId },
      { organizationId: user.dealerId },
      { employeeId: { $in: dealerUserIds } },
      { inspectorId: { $in: dealerUserIds } }
    ]
  };
};

const addAndCondition = (query, condition) => {
  if (!condition || !Object.keys(condition).length) return query;
  if (query.$and) {
    query.$and.push(condition);
    return query;
  }
  query.$and = [condition];
  return query;
};

const normalizeInspectionResult = (value) => String(value || '').trim().toUpperCase();
const normalizeMovementType = (value) => String(value || 'NONE').trim().toUpperCase();
const toCount = (value) => Math.max(0, Number(value) || 0);
const summarizeResponses = (responses = []) =>
  responses
    .filter((item) => item?.answer !== undefined && item?.answer !== null && item?.answer !== '')
    .map((item) => `${item.question || item.questionId}: ${Array.isArray(item.answer) ? item.answer.join(', ') : item.answer}`)
    .join('; ');
const stageLabel = (stageNumber, stage) => stage?.stageName || `Stage ${stageNumber}`;

const getProductWithCategoryForResponse = async (response, qrCode, user) => {
  const codeCandidates = [
    qrCode?.code,
    response?.code,
    response?.productId
  ]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  const productName = String(response?.productName || '').trim();

  if (!codeCandidates.length && !productName) return null;

  const directProduct = await Product.findOne({
    ...tenantDealerFilter(user),
    $or: [
      ...codeCandidates.map((code) => ({ code })),
      ...(productName ? [{ productName }] : [])
    ]
  })
    .populate('category', 'name')
    .lean();
  if (directProduct) return directProduct;

  const item = await ProductItem.findOne({ code: { $in: codeCandidates }, ...tenantDealerFilter(user) }).lean();
  if (!item) return null;

  if (item.rootProductId) {
    const productById = await Product.findOne({ _id: item.rootProductId, ...tenantDealerFilter(user) })
      .populate('category', 'name')
      .lean();
    if (productById) return productById;
  }

  if (item.rootCode) {
    return Product.findOne({ code: item.rootCode, ...tenantDealerFilter(user) })
      .populate('category', 'name')
      .lean();
  }

  return null;
};

const employeeIdMatch = (employeeId) => {
  const ids = [employeeId].filter(Boolean);
  const asString = employeeId ? String(employeeId) : '';
  if (asString && mongoose.Types.ObjectId.isValid(asString)) {
    ids.push(new mongoose.Types.ObjectId(asString));
  }

  return { $or: ids.map((id) => ({ employee: id })) };
};

const validateEmployeeStageAccess = ({ employee, currentStage, stages = [] }) => {
  if (!isRoleScopedWorker(employee)) {
    return {
      allowed: true,
      response: {
        status: 'success',
        action: 'OPEN_DETAILS_PAGE',
        message: `Access granted. Loading product details for stage ${stageLabel(currentStage?.stageNumber, currentStage)}.`
      }
    };
  }

  const assignedStageNumbers = Array.isArray(employee.assignedStages) && employee.assignedStages.length
    ? employee.assignedStages.map((stage) => Number(stage.stageNumber || stage)).filter(Number.isFinite)
    : [Number(employee.manufacturingLevel || 1)];
  const productStage = Number(currentStage?.stageNumber || 1);
  const assignedStageName = assignedStageNumbers
    .map((stageNumber) => stageLabel(stageNumber, stages.find((stage) => Number(stage.stageNumber) === stageNumber)))
    .join(', ');
  const productStageName = stageLabel(productStage, currentStage);

  if (assignedStageNumbers.includes(productStage)) {
    return {
      allowed: true,
      response: {
        status: 'success',
        action: 'OPEN_DETAILS_PAGE',
        message: `Access granted. Loading product details for stage ${productStageName}.`
      }
    };
  }

  return {
    allowed: false,
    response: {
      status: 'error',
      action: 'SHOW_ALERT',
      message: `Access Denied. The product is still in ${productStageName} and cannot be processed at your current stage (${assignedStageName}).`
    }
  };
};

const canEmployeeProcessStage = (employee, stageNumber, finalStage = false) => {
  if (!isRoleScopedWorker(employee)) return true;
  const assignedRole = finalStage ? employee.assignedFinalStageRole : employee.assignedRole;
  const assignedStages = finalStage ? employee.assignedFinalStages : employee.assignedStages;
  if (finalStage && !assignedRole) return false;
  if (assignedRole && (!Array.isArray(assignedStages) || assignedStages.length === 0)) return true;
  const assignedStageNumbers = Array.isArray(assignedStages) && assignedStages.length
    ? assignedStages.map((stage) => Number(stage.stageNumber || stage)).filter(Number.isFinite)
    : [Number(employee.manufacturingLevel || 1)];
  return assignedStageNumbers.includes(Number(stageNumber));
};

const roleIdForInspectionScope = (employee, finalStage = false) => {
  if (!finalStage) return employee.assignedRole;
  return employee.assignedFinalStageRole;
};

const getEmployeeRolePermission = async (employee, productId, finalStage = false) => {
  if (!isRoleScopedWorker(employee)) return null;
  const roleId = roleIdForInspectionScope(employee, finalStage);
  if (!roleId || !productId) return { allowed: false, stageNumbers: [] };

  const role = await Role.findById(roleId).lean();
  if (!role) return { allowed: false, stageNumbers: [] };

  const productIdString = String(productId);
  const directlyAssignedProducts = new Set((role.products || []).map((id) => String(id)));
  const products = (role.permissions || []).flatMap((category) =>
    category.subcategories?.length
      ? category.subcategories.flatMap((subcategory) => subcategory.products || [])
      : category.products || []
  );
  const permission = products.find((product) => String(product.productId) === productIdString);
  if (!permission && !directlyAssignedProducts.has(productIdString)) return { allowed: false, stageNumbers: [] };

  return {
    allowed: true,
    stageNumbers: (permission?.stages || []).map((stage) => Number(stage.stageNumber)).filter(Number.isFinite)
  };
};

const getEmployeeAssignedProductIds = async (employee, finalStage = false) => {
  if (!isRoleScopedWorker(employee)) return null;

  const productIds = new Set();

  const roleId = roleIdForInspectionScope(employee, finalStage);
  if (roleId) {
    const role = await Role.findById(roleId).select('products permissions').lean();
    if (role) {
      (role.products || []).forEach((id) => productIds.add(String(id)));
      (role.permissions || []).forEach((category) => {
        (category.products || []).forEach((product) => {
          if (product.productId) productIds.add(String(product.productId));
        });
        (category.subcategories || []).forEach((subcategory) => {
          (subcategory.products || []).forEach((product) => {
            if (product.productId) productIds.add(String(product.productId));
          });
        });
      });
    }
  }

  return Array.from(productIds);
};

const getEmployeeRolePermissionMap = async (employee, finalStage = false) => {
  if (!isRoleScopedWorker(employee)) return null;
  const roleId = roleIdForInspectionScope(employee, finalStage);
  if (!roleId) return new Map();

  const role = await Role.findById(roleId).select('products permissions').lean();
  if (!role) return new Map();

  const permissions = new Map();
  (role.products || []).forEach((id) => {
    permissions.set(String(id), { allowed: true, stageNumbers: [] });
  });
  (role.permissions || []).forEach((category) => {
    const assignProduct = (product) => {
      if (!product?.productId) return;
      permissions.set(String(product.productId), {
        allowed: true,
        stageNumbers: (product.stages || []).map((stage) => Number(stage.stageNumber)).filter(Number.isFinite)
      });
    };
    (category.products || []).forEach(assignProduct);
    (category.subcategories || []).forEach((subcategory) => {
      (subcategory.products || []).forEach(assignProduct);
    });
  });

  return permissions;
};

const normalizeObjectIdString = (value) => {
  const raw = String(value || '').trim();
  return mongoose.Types.ObjectId.isValid(raw) ? raw : '';
};

const getResponseProduct = async (response, user) => {
  const productObjectId = normalizeObjectIdString(response?.productId);
  if (productObjectId) {
    const product = await Product.findOne({ _id: productObjectId, ...tenantDealerFilter(user) }).select('code productName').lean();
    if (product) return product;
  }

  const candidates = [response?.code, response?.productId, response?.productName]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  if (!candidates.length) return null;

  return Product.findOne({
    ...tenantDealerFilter(user),
    $or: [
      { code: { $in: candidates } },
      { productName: { $in: candidates } }
    ]
  }).select('code productName').lean();
};

const canInspectorVerifySubmission = async (inspector, response) => {
  if (inspector?.role === 'admin' || inspector?.role === 'superadmin') return true;
  if (inspector?.role !== 'inspector') return false;
  const finalStage = Boolean(response?.finalStage);
  if (!canEmployeeProcessStage(inspector, response?.stageNumber, finalStage)) return false;

  const assignedProductIds = await getEmployeeAssignedProductIds(inspector, finalStage);
  if (assignedProductIds === null) return true;
  if (!assignedProductIds.length) return false;

  const product = await getResponseProduct(response, inspector);
  if (!product?._id) return false;
  if (!assignedProductIds.includes(String(product._id))) return false;

  const rolePermission = await getEmployeeRolePermission(inspector, product._id, finalStage);
  return Boolean(
    rolePermission?.allowed
    && (!rolePermission.stageNumbers.length || rolePermission.stageNumbers.includes(Number(response?.stageNumber)))
  );
};

const findAnswerOptionMeta = (questions = [], answer = {}) => {
  const answerQuestionId = String(answer?.questionId || '').trim();
  const answerOptionKey = String(answer?.optionKey || '').trim();

  const scanQuestions = (items = [], inherited = {}) => {
    for (const question of items || []) {
      const questionId = String(question?.questionId || question?.id || '').trim();
      const questionMeta = {
        assemblyProcess: question?.assemblyProcess || inherited.assemblyProcess || '',
        partDetails: question?.partDetails || inherited.partDetails || ''
      };
      for (const option of question?.options || []) {
        const optionLabel = String(option?.label || option?.value || '').trim();
        const optionId = String(option?.optionId || option?.id || '').trim();
        const optionMeta = {
          assemblyProcess: option?.assemblyProcess || questionMeta.assemblyProcess || '',
          partDetails: option?.partDetails || questionMeta.partDetails || ''
        };
        if (questionId === answerQuestionId && answerOptionKey && [optionId, optionLabel].includes(answerOptionKey)) {
          return optionMeta;
        }
        const nestedMatch = scanQuestions(option?.subQuestions || [], optionMeta);
        if (nestedMatch?.assemblyProcess || nestedMatch?.partDetails) return nestedMatch;
      }
      if (questionId === answerQuestionId && (questionMeta.assemblyProcess || questionMeta.partDetails)) {
        return questionMeta;
      }
    }
    return null;
  };

  return scanQuestions(questions);
};

const getAnswerReportContext = async (response = {}) => {
  const answers = [
    ...(response.responses || []),
    ...(response.rejectionFormResponses || []),
    ...(response.reworkFormResponses || [])
  ];
  const countAnswers = answers.filter((answer) => normalizeReportText(answer?.type) === 'count');
  let processName = countAnswers
    .map((answer) => String(answer?.assemblyProcess || '').trim())
    .find(Boolean);
  let partName = countAnswers
    .map((answer) => String(answer?.partDetails || answer?.partName || '').trim())
    .find(Boolean);

  if ((!processName || !partName) && response?.productName) {
    const config = await ManufacturingConfig.findOne({
      productName: response.productName
    }).lean();
    const stage = (config?.stages || []).find((item) => Number(item.stageNumber) === Number(response?.stageNumber));
    const formBuckets = [
      { answers: response.responses || [], questions: stage?.reviewForm?.questions || [] },
      { answers: response.rejectionFormResponses || [], questions: stage?.reviewForm?.rejectionForm?.questions || [] },
      { answers: response.reworkFormResponses || [], questions: stage?.reviewForm?.reworkForm?.questions || [] }
    ];

    for (const bucket of formBuckets) {
      for (const answer of (bucket.answers || []).filter((item) => normalizeReportText(item?.type) === 'count')) {
        const meta = findAnswerOptionMeta(bucket.questions, answer);
        if (!processName && meta?.assemblyProcess) processName = String(meta.assemblyProcess).trim();
        if (!partName && meta?.partDetails) partName = String(meta.partDetails).trim();
        if (processName && partName) break;
      }
      if (processName && partName) break;
    }
  }

  return { processName, partName };
};

const buildInspectorSubmissionPayload = async (response, verification = null) => {
  const classification = getInspectionClassification(response);
  const answerContext = await getAnswerReportContext(response);
  return {
    _id: response._id,
    productId: response.productId || '',
    productName: response.productName || response.code || '-',
    partNumber: response.code || response.partName || response.partKey || '-',
    processName: answerContext.processName || response.assemblyProcess || response.processName || response.stageName || classification.processName || '-',
    partName: answerContext.partName || response.partName || classification.partName || response.productName || '-',
    batchNumber: response.batchNo || response.qrId || response.itemId || '-',
    stageNumber: response.stageNumber,
    stageName: response.stageName,
    employeeId: response.employee,
    employeeName: response.employeeName || 'Employee',
    employeeAcceptedCount: Number(response.acceptedCount || 0),
    employeeRejectedCount: Number(response.rejectedCount || 0),
    employeeReworkCount: Number(response.reworkCount || 0),
    submittedAt: response.submittedAt || response.createdAt,
    verification: verification ? {
      _id: verification._id,
      inspectorAcceptedCount: verification.inspectorAcceptedCount,
      difference: verification.difference,
      verificationStatus: verification.verificationStatus,
      remarks: verification.remarks,
      verifiedAt: verification.verifiedAt
    } : null
  };
};

const getVerificationStatus = (difference) => {
  if (difference === 0) return 'matched';
  return difference > 0 ? 'over_count' : 'under_count';
};

const getCurrentQrForCodes = async (codes = []) => {
  const normalizedCodes = codes.filter(Boolean);
  if (!normalizedCodes.length) return null;

  return QRCode.findOne({ code: { $in: normalizedCodes } })
    .sort({ currentStage: -1, updatedAt: -1 })
    .lean();
};

const getAvailableCountForStage = async (codes = [], stageNumber, session = null) => {
  const normalizedCodes = codes.filter(Boolean);
  const normalizedStageNumber = Number(stageNumber);
  if (!normalizedCodes.length || !Number.isFinite(normalizedStageNumber)) return 0;

  const productStages = await ProductStage.find({
    code: { $in: normalizedCodes },
    stageNumber: normalizedStageNumber
  }).session(session).lean();

  const productStageCount = productStages.reduce((sum, row) => {
    const pending = row.pendingCount == null ? NaN : Number(row.pendingCount);
    if (Number.isFinite(pending)) return sum + Math.max(pending, 0);
    const available = Number(row.availableQuantity || 0);
    const processed = Number(row.acceptedCount || 0)
      + Number(row.rejectedCount || 0)
      + Number(row.reworkCount || 0);
    return sum + Math.max(available - processed, 0);
  }, 0);
  if (productStages.length) return productStageCount;

  const qrCount = await QRCode.countDocuments({
    code: { $in: normalizedCodes },
    currentStage: normalizedStageNumber
  }).session(session);
  if (qrCount > 0) return qrCount;

  const processingStages = await ProcessingStage.find({
    code: { $in: normalizedCodes },
    stageNumber: normalizedStageNumber,
    $or: [{ qrId: { $exists: false } }, { qrId: null }]
  }).session(session).lean();

  return processingStages.reduce((sum, row) => {
    const input = Number(row.inputQuantity || 0);
    const processed = Number(row.acceptedQuantity || 0)
      + Number(row.rejectedQuantity || 0)
      + Number(row.reworkQuantity || 0);
    return sum + Math.max(input - processed, 0);
  }, 0);
};

const getFinalStageAvailability = async (codes = [], stageNumber) => {
  const normalizedCodes = codes.filter(Boolean);
  const availableCount = await getAvailableCountForStage(normalizedCodes, stageNumber);
  if (availableCount > 0 || !normalizedCodes.length || !Number.isFinite(Number(stageNumber))) {
    return { availableCount, inspectionCompleted: false };
  }

  const previousInspection = await InspectionFormResponse.exists({
    code: { $in: normalizedCodes },
    finalStage: true,
    stageNumber: Number(stageNumber)
  });
  return { availableCount, inspectionCompleted: Boolean(previousInspection) };
};

const buildEmployeeStageRows = async ({ codes = [], stages = [], employee, productId, currentStageNumber, finalStage = false }) => {
  const normalizedCodes = codes.filter(Boolean);
  const rolePermission = await getEmployeeRolePermission(employee, productId, finalStage);
  const uniqueStages = Array.from(
    (stages || []).reduce((rowsByNumber, stage) => {
      const stageNumber = Number(stage?.stageNumber);
      if (!Number.isFinite(stageNumber) || rowsByNumber.has(stageNumber)) return rowsByNumber;
      rowsByNumber.set(stageNumber, stage);
      return rowsByNumber;
    }, new Map()).values()
  ).sort((a, b) => Number(a.stageNumber) - Number(b.stageNumber));

  return Promise.all(
    uniqueStages.map(async (stage) => {
      const isCurrent = Number(stage.stageNumber) === Number(currentStageNumber);
      const assignedStageNumbers = rolePermission?.stageNumbers || [];
      const isAssigned = !isRoleScopedWorker(employee)
        || (rolePermission?.allowed && (assignedStageNumbers.length === 0 || assignedStageNumbers.includes(Number(stage.stageNumber))));
      const availability = finalStage
        ? await getFinalStageAvailability(normalizedCodes, stage.stageNumber)
        : {
            availableCount: normalizedCodes.length
              ? await getAvailableCountForStage(normalizedCodes, stage.stageNumber)
              : 0,
            inspectionCompleted: false
          };
      const availableCount = availability.availableCount;
      const isOpenIntakeStage = Number(stage.stageNumber) === 1;
      return {
        stageNumber: stage.stageNumber,
        stageName: stage.stageName,
        productionLine: stage.productionLine || '',
        reportType: stage.reportType || '',
        processKey: stage.processKey || '',
        processName: stage.processName || stage.stageName || '',
        partKey: stage.partKey || '',
        partName: stage.partName || '',
        stageType: stage.stageType,
        isCurrent,
        isAssigned,
        selectable: isAssigned && (finalStage ? availableCount > 0 : isOpenIntakeStage || availableCount > 0),
        availableCount,
        inspectionCompleted: availability.inspectionCompleted
      };
    })
  );
};

const buildAnalysisForms = (stage, formType) => {
  let formDefinition;
  if (formType === 'rejection') {
    formDefinition = stage?.reviewForm?.rejectionForm;
  } else if (formType === 'rework') {
    formDefinition = stage?.reviewForm?.reworkForm;
  } else if (formType === 'inspection') {
    formDefinition = stage?.reviewForm?.okForm || null;
  }
  const questions = formDefinition?.questions || formDefinition?.outcomes || [];
  if (!questions.length) return [];

  const typeName = formType === 'rejection' ? 'Rejection' : formType === 'rework' ? 'Rework' : 'Inspection';
  return [{
    formId: formDefinition.formId || `stage-${stage.stageNumber}-${formType}`,
    formName: formDefinition.formName || `${stage.stageName} ${typeName} Analysis`,
    questions
  }];
};

exports.scanQRCode = async (req, res) => {
  try {
    const { qrId } = req.body;
    if (!qrId) return res.status(400).json({ message: 'qrId is required' });

    const qrCode = await QRCode.findOne({ qrId });
    if (!qrCode) return res.status(404).json({ message: 'QR code not found' });

    const payload = await buildProductPayload(qrCode);
    const access = validateEmployeeStageAccess({ employee: req.user, currentStage: payload.currentStage, stages: payload.stages });

    if (!access.allowed) {
      return res.status(403).json(access.response);
    }

    await InspectionScanLog.create({
      qrCode: qrCode._id,
      qrId: qrCode.qrId,
      itemId: qrCode.qrId,
      employee: req.user._id,
      employeeName: getEmployeeName(req.user),
      productName: payload.productInfo.productName,
      code: qrCode.code,
      partDescription: payload.productInfo.partDescription,
      stageNumber: payload.currentStage.stageNumber,
      stageName: payload.currentStage.stageName,
      status: 'SCANNED',
      actionTaken: 'SCAN',
      location: payload.currentStage.stageName
    });

    res.json({
      ...access.response,
      ...payload
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getProductForEmployee = async (req, res) => {
  try {
    const { code } = req.params;
    const qrCode = await QRCode.findOne({
      $or: [
        { qrId: code },
        { code },
        { batchNo: code }
      ]
    }).sort({ updatedAt: -1 });

    if (!qrCode) return res.status(404).json({ message: 'Product item not found' });

    const payload = await buildProductPayload(qrCode);
    const rolePermission = await getEmployeeRolePermission(req.user, payload.product?._id);
    if (['employee', 'inspector'].includes(req.user?.role) && !rolePermission?.allowed) {
      return res.status(403).json({ message: 'This product is not assigned to your role' });
    }
    const access = validateEmployeeStageAccess({ employee: req.user, currentStage: payload.currentStage, stages: payload.stages });

    if (!access.allowed) {
      return res.status(403).json(access.response);
    }

    await InspectionScanLog.create({
      qrCode: qrCode._id,
      qrId: qrCode.qrId,
      employee: req.user._id,
      employeeName: getEmployeeName(req.user),
      productName: payload.productInfo.productName,
      code: qrCode.code,
      batchNo: qrCode.batchNo,
      itemId: qrCode.qrId,
      partDescription: payload.productInfo.partDescription,
      stageNumber: payload.currentStage.stageNumber,
      stageName: payload.currentStage.stageName,
      status: 'SCANNED',
      actionTaken: 'LOOKUP',
      location: payload.currentStage.stageName
    });

    res.json({
      ...access.response,
      product: {
        ...payload.productInfo,
        batchNo: qrCode.batchNo || '',
        itemId: qrCode.qrId,
        totalIdealItems: await QRCode.countDocuments({ code: qrCode.code, ...tenantDealerFilter(req.user) }),
        createdDate: qrCode.createdAt,
        nextStage: payload.stages.find((stage) => Number(stage.stageNumber) === Number(payload.currentStage.stageNumber) + 1)?.stageName || 'Final Stage'
      },
      stage: payload.currentStage,
      stages: payload.stages,
      forms: payload.forms,
      itemState: payload.itemState,
      history: await InspectionFormResponse.find(await scopedInspectionResponseQuery(req.user, { qrId: qrCode.qrId })).sort({ submittedAt: -1 }).limit(10),
      qrCode: payload.qrCode
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.searchProductsForEmployee = async (req, res) => {
  try {
    const { q = '', finalStage } = req.query;
    const term = String(q).trim();
    const isFinalStage = finalStage === 'true';
    const assignedProductIds = await getEmployeeAssignedProductIds(req.user, isFinalStage);
    if (['employee', 'inspector'].includes(req.user?.role) && assignedProductIds.length === 0) return res.json([]);

    // If employee searches by product name, we must return product-level entry
    // and show overall total QR count under that product.
    const productFilter = assignedProductIds === null ? {} : { _id: { $in: assignedProductIds } };
    const productRows = await Product.find(
      term
        ? { ...productFilter,
            $or: [
              { productName: { $regex: term, $options: 'i' } },
              { code: { $regex: term, $options: 'i' } }
            ]
          }
        : productFilter
    )
      .limit(50)
      .select('_id productName code')
      .lean();

    if (isFinalStage) {
      const rows = await Promise.all(productRows.filter((product) => product.code).map(async (product) => {
        const { stages } = await resolveProductContext(product.code, { finalStagesOnly: true });
        const stageRows = await buildEmployeeStageRows({
          codes: [product.code], stages, employee: req.user, productId: product._id, finalStage: true
        });
        const assignedStages = stageRows.filter((stage) => stage.isAssigned);
        const currentStage = assignedStages.find((stage) => stage.selectable) || assignedStages[0];
        if (!currentStage) return null;
        return {
          productId: product._id,
          productName: product.productName,
          code: product.code,
          batchNo: '',
          availableCount: currentStage.availableCount,
          currentStage: currentStage.stageNumber
        };
      }));
      return res.json(rows.filter(Boolean).slice(0, 20));
    }

    // Requirement: employee portal dropdown/list should show each product ONCE (union by productName),
    // even if multiple QR codes exist for the same code/productName.
    // We therefore always collapse to a single row per productName when term matches productName.
    const matchedByProductName = term
      ? productRows.filter((p) => String(p.productName || '').toLowerCase().includes(term.toLowerCase()))
      : productRows;

    if (matchedByProductName.length) {
      const uniqueProductNames = Array.from(new Set(matchedByProductName.map((p) => p.productName).filter(Boolean)));
      const productsByName = matchedByProductName.reduce((map, product) => {
        const products = map.get(product.productName) || [];
        products.push(product);
        map.set(product.productName, products);
        return map;
      }, new Map());
      const allCodes = Array.from(new Set(matchedByProductName.map((p) => p.code).filter(Boolean)));
      const permissionMap = await getEmployeeRolePermissionMap(req.user, isFinalStage);
      const [productStageCounts, qrStageCounts, processingStageCounts, latestQrRows] = await Promise.all([
        allCodes.length
          ? ProductStage.aggregate([
              { $match: { code: { $in: allCodes } } },
              {
                $group: {
                  _id: { code: '$code', stageNumber: '$stageNumber' },
                  count: {
                    $sum: {
                      $max: [
                        {
                          $ifNull: [
                            '$pendingCount',
                            {
                              $subtract: [
                                { $ifNull: ['$availableQuantity', 0] },
                                {
                                  $add: [
                                    { $ifNull: ['$acceptedCount', 0] },
                                    { $ifNull: ['$rejectedCount', 0] },
                                    { $ifNull: ['$reworkCount', 0] }
                                  ]
                                }
                              ]
                            }
                          ]
                        },
                        0
                      ]
                    }
                  }
                }
              }
            ])
          : [],
        allCodes.length
          ? QRCode.aggregate([
              { $match: { code: { $in: allCodes } } },
              { $group: { _id: { code: '$code', stageNumber: '$currentStage' }, count: { $sum: 1 } } }
            ])
          : [],
        allCodes.length
          ? ProcessingStage.aggregate([
              {
                $match: {
                  code: { $in: allCodes },
                  $or: [{ qrId: { $exists: false } }, { qrId: null }]
                }
              },
              {
                $group: {
                  _id: { code: '$code', stageNumber: '$stageNumber' },
                  count: {
                    $sum: {
                      $max: [
                        {
                          $subtract: [
                            { $ifNull: ['$inputQuantity', 0] },
                            {
                              $add: [
                                { $ifNull: ['$acceptedQuantity', 0] },
                                { $ifNull: ['$rejectedQuantity', 0] },
                                { $ifNull: ['$reworkQuantity', 0] }
                              ]
                            }
                          ]
                        },
                        0
                      ]
                    }
                  }
                }
              }
            ])
          : [],
        allCodes.length
          ? QRCode.aggregate([
              { $match: { code: { $in: allCodes } } },
              { $sort: { updatedAt: -1, currentStage: -1 } },
              { $group: { _id: '$code', currentStage: { $first: '$currentStage' }, updatedAt: { $first: '$updatedAt' } } }
            ])
          : []
      ]);
      const countByCodeStage = new Map(productStageCounts.map((row) => [`${row._id.code}:${row._id.stageNumber}`, Number(row.count || 0)]));
      qrStageCounts.forEach((row) => {
        const key = `${row._id.code}:${row._id.stageNumber}`;
        if (!countByCodeStage.has(key)) countByCodeStage.set(key, Number(row.count || 0));
      });
      processingStageCounts.forEach((row) => {
        const key = `${row._id.code}:${row._id.stageNumber}`;
        if (!countByCodeStage.has(key)) countByCodeStage.set(key, Number(row.count || 0));
      });
      const latestStageByCode = new Map(latestQrRows.map((row) => [row._id, Number(row.currentStage || 0)]));

      const rows = [];
      for (const productName of uniqueProductNames) {
        const products = productsByName.get(productName) || [];
        const codes = products.map((p) => p.code).filter(Boolean);
        const firstProduct = products[0];
        const permission = permissionMap?.get(String(firstProduct?._id)) || null;
        const stageNumbers = Array.from(new Set(
          Array.from(countByCodeStage.keys())
            .filter((key) => codes.some((code) => key.startsWith(`${code}:`)))
            .map((key) => Number(key.split(':').pop()))
            .filter(Number.isFinite)
        ));
        const permittedStageNumbers = permission?.stageNumbers?.length ? permission.stageNumbers : stageNumbers;
        const stageCounts = permittedStageNumbers.map((stageNumber) => ({
          stageNumber,
          count: codes.reduce((sum, code) => sum + (countByCodeStage.get(`${code}:${stageNumber}`) || 0), 0)
        }));
        const availableCount = permission?.stageNumbers?.length
          ? stageCounts.reduce((sum, item) => sum + item.count, 0)
          : stageCounts.reduce((sum, item) => sum + item.count, 0);
        const firstAvailableStage = stageCounts.find((item) => item.count > 0);
        const latestStage = codes.map((code) => latestStageByCode.get(code)).find(Boolean);

        rows.push({
          productId: firstProduct?._id || null,
          productName,
          code: codes[0] || '',
          batchNo: '',
          availableCount,
          currentStage: latestStage || firstAvailableStage?.stageNumber || 1
        });
      }

      const normalizedTerm = term.toLowerCase();
      rows.sort((a, b) => {
        const aName = String(a.productName || '').toLowerCase();
        const bName = String(b.productName || '').toLowerCase();
        const aCode = String(a.code || '').toLowerCase();
        const bCode = String(b.code || '').toLowerCase();
        const score = (name, code) => {
          if (name === normalizedTerm || code === normalizedTerm) return 0;
          if (name.startsWith(normalizedTerm) || code.startsWith(normalizedTerm)) return 1;
          return 2;
        };
        return score(aName, aCode) - score(bName, bCode) || aName.localeCompare(bName);
      });

      return res.json(rows.slice(0, 20));
    }

    // No productName matches: fall back to empty result.
    return res.json([]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getBatchProductForEmployee = async (req, res) => {
  try {
    const { key } = req.params;
    const { finalStage } = req.query;
    const isFinalStage = finalStage === 'true';
    const assignedProductIds = await getEmployeeAssignedProductIds(req.user, isFinalStage);
    const productScope = assignedProductIds === null ? {} : { _id: { $in: assignedProductIds } };

    const productMatch = await Product.findOne({
      ...productScope,
      $or: [
        { productName: key },
        {
          productName: {
            $regex: `^${String(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
            $options: 'i'
          }
        },
        { code: key }
      ]
    });

    // If matched by productName, compute total QR count under that product name.
    if (productMatch?.productName) {
      const rolePermission = await getEmployeeRolePermission(req.user, productMatch._id, isFinalStage);
      if (['employee', 'inspector'].includes(req.user?.role) && !rolePermission?.allowed) {
        const roleLabel = isFinalStage ? 'final stage role' : 'assigned role';
        if (isFinalStage && !req.user.assignedFinalStageRole) {
          return res.status(403).json({ message: 'No final stage role has been assigned to your account. Please contact your administrator.' });
        }
        return res.status(403).json({ message: `This product is not assigned to your ${roleLabel}` });
      }
      const matchedProducts = isFinalStage
        ? [productMatch]
        : await Product.find({ productName: productMatch.productName, ...productScope }).select('code').lean();
      const codes = matchedProducts.map((p) => p.code).filter(Boolean);

      const currentQr = await getCurrentQrForCodes(codes);

      const primaryCode = currentQr?.code || codes[0] || productMatch.code;
      const { config, stages } = await resolveProductContext(primaryCode, { finalStagesOnly: isFinalStage });
      const preliminaryStageRows = await buildEmployeeStageRows({ codes, stages, employee: req.user, productId: productMatch._id, finalStage: isFinalStage });
      const firstAvailableStage = preliminaryStageRows.find((stage) => isFinalStage ? stage.selectable : stage.availableCount > 0);
      const firstAssignedStage = isFinalStage ? preliminaryStageRows.find((stage) => stage.isAssigned) : null;
      if (isFinalStage && !firstAssignedStage) {
        return res.status(403).json({ message: 'No configured final stage for this product is assigned to your role' });
      }
      const currentStageNumber = firstAvailableStage?.stageNumber || firstAssignedStage?.stageNumber || stages[0]?.stageNumber || 1;
      const currentStage = getStageByNumber(stages, currentStageNumber);
      const stageRows = preliminaryStageRows.map((stage) => ({ ...stage, isCurrent: Number(stage.stageNumber) === Number(currentStageNumber) }));

      if (!isFinalStage && isRoleScopedWorker(req.user) && !stageRows.some((stage) => stage.selectable)) {
        return res.status(403).json({ message: `This product is currently at ${currentStage.stageName}, which is not assigned to your assigned role` });
      }

      const availableCount = stageRows.find((stage) => stage.isCurrent)?.availableCount || 0;

      await InspectionScanLog.create({
        qrCode: currentQr?._id,
        qrId: currentQr?.qrId || primaryCode || productMatch.productName,
        itemId: currentQr?.qrId || '',
        employee: req.user._id,
        employeeName: getEmployeeName(req.user),
        productName: productMatch.productName,
        code: primaryCode,
        batchNo: '',
        partDescription: productMatch.description || productMatch.productName || '',
        stageNumber: currentStage.stageNumber,
        stageName: currentStage.stageName,
        status: 'SCANNED',
        actionTaken: 'LOOKUP',
        location: currentStage.stageName
      });

      res.json({
        product: {
          productId: productMatch._id,
          productName: productMatch.productName,
          code: primaryCode,
          batchNo: '',
          partDescription: productMatch.description || productMatch.productName || '',
          availableCount,
          createdDate: productMatch.createdAt || currentQr?.createdAt || null,
          currentStage: currentStage.stageName,
          currentStageNumber
        },
        stage: currentStage,
        stages: stageRows,
        forms: isFinalStage ? [] : (() => {
          const questions = currentStage?.reviewForm?.questions || currentStage?.reviewForm?.outcomes || [];
          return questions.length
            ? [
                {
                  formId: currentStage.reviewForm.formId || `stage-${currentStage.stageNumber}-inspection`,
                  formName: currentStage.reviewForm.formName || `${currentStage.stageName} Inspection`,
                  questions
                }
              ]
            : [];
        })(),
        rejectionForms: buildAnalysisForms(currentStage, 'rejection'),
        reworkForms: buildAnalysisForms(currentStage, 'rework'),
        configId: config?._id
      });
      return;
    }

    // Fallback: key matched by code/batch.
    const qrCode = await QRCode.findOne({
      $or: [
        { code: key },
        { batchNo: key },
        ...(productMatch?.code ? [{ code: productMatch.code }] : [])
      ]
    }).sort({ updatedAt: -1 });

    if (!qrCode && !productMatch) return res.status(404).json({ message: 'Product not found' });

    const code = qrCode?.code || productMatch.code;
    const { product, config, stages } = await resolveProductContext(code, { finalStagesOnly: isFinalStage });
    const resolvedProduct = product || productMatch;
    const rolePermission = await getEmployeeRolePermission(req.user, resolvedProduct?._id, isFinalStage);
    if (['employee', 'inspector'].includes(req.user?.role) && !rolePermission?.allowed) {
      if (isFinalStage && !req.user.assignedFinalStageRole) {
        return res.status(403).json({ message: 'No final stage role has been assigned to your account. Please contact your administrator.' });
      }
      const roleLabel = isFinalStage ? 'final stage role' : 'assigned role';
      return res.status(403).json({ message: `This product is not assigned to your ${roleLabel}` });
    }
    const finalStageRows = isFinalStage
      ? await buildEmployeeStageRows({ codes: [code], stages, employee: req.user, productId: resolvedProduct?._id, finalStage: true })
      : [];
    const finalStageRow = finalStageRows.find((stage) => stage.selectable) || finalStageRows.find((stage) => stage.isAssigned);
    if (isFinalStage && !finalStageRow) {
      return res.status(403).json({ message: 'No configured final stage for this product is assigned to your role' });
    }
    const currentStageNumber = finalStageRow?.stageNumber || stages[0]?.stageNumber || 1;
    const currentStage = getStageByNumber(stages, currentStageNumber);
    const availableCount = isFinalStage
      ? finalStageRow.availableCount
      : await getAvailableCountForStage([code], currentStageNumber) ||
        qrCode?.quantity ||
        resolvedProduct?.quantity ||
        resolvedProduct?.stock ||
        0;

    await InspectionScanLog.create({
      qrCode: qrCode?._id,
      qrId: qrCode?.qrId || code,
      itemId: qrCode?.qrId || '',
      employee: req.user._id,
      employeeName: getEmployeeName(req.user),
      productName: resolvedProduct?.productName || code,
      code,
      batchNo: qrCode?.batchNo || '',
      partDescription: resolvedProduct?.description || resolvedProduct?.productName || '',
      stageNumber: currentStage.stageNumber,
      stageName: currentStage.stageName,
      status: 'SCANNED',
      actionTaken: 'LOOKUP',
      location: currentStage.stageName
    });

    res.json({
      product: {
        productId: resolvedProduct?._id || qrCode?._id,
        productName: resolvedProduct?.productName || code,
        code,
        batchNo: qrCode?.batchNo || '',
        partDescription: resolvedProduct?.description || resolvedProduct?.productName || '',
        availableCount,
        createdDate: resolvedProduct?.createdAt || qrCode?.createdAt || null,
        currentStage: currentStage.stageName,
        currentStageNumber
      },
      stage: currentStage,
      stages: isFinalStage
        ? finalStageRows.map((stage) => ({ ...stage, isCurrent: stage === finalStageRow }))
        : await buildEmployeeStageRows({ codes: [code], stages, employee: req.user, productId: resolvedProduct?._id, currentStageNumber }),
      forms: isFinalStage ? [] : (() => {
        const questions = currentStage?.reviewForm?.questions || currentStage?.reviewForm?.outcomes || [];
        return questions.length
          ? [
              {
                formId: currentStage.reviewForm.formId || `stage-${currentStage.stageNumber}-inspection`,
                formName: currentStage.reviewForm.formName || `${currentStage.stageName} Inspection`,
                questions
              }
            ]
          : [];
      })(),
      rejectionForms: buildAnalysisForms(currentStage, 'rejection'),
      reworkForms: buildAnalysisForms(currentStage, 'rework'),
      configId: config?._id
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.submitBatchInspectionResponse = async (req, res) => {
  try {
    const {
      productId = '',
      code,
      batchNo = '',
      productName = '',
      productionLine = '',
      reportType = '',
      processKey = '',
      processName = '',
      partKey = '',
      partName = '',
      stageId,
      stageName = '',
      acceptedCount,
      rejectedCount,
      reworkCount,
      inspectionFormResponses = [],
      rejectionFormResponses = [],
      reworkFormResponses = [],
      remarks = '',
      finalStage = false
    } = req.body;

    if (!code) return res.status(400).json({ message: 'code is required' });
    const stageNumber = Number(stageId);
    if (!Number.isFinite(stageNumber)) return res.status(400).json({ message: 'stageId is required' });
    if (!canEmployeeProcessStage(req.user, stageNumber, Boolean(finalStage))) {
      return res.status(403).json({ message: 'You are not assigned to this manufacturing stage' });
    }

    // Accepted: use the submitted UI count as-is.
    // Rejected/Rework: derive counts from selected options in the corresponding analysis forms.
    // This matches the task requirement: counts must be computed based on the options selected,
    // and if multiple choice exists under each option, we aggregate it into the overall reject count.

    const deriveChoiceCountsFromResponses = (responses = []) => {
      // Expected shape from QuestionCountGrid:
      // - Selection response: { questionId, question, type: 'checkbox'|'multiSelect'|'radio'..., answer: string|string[] }
      // - Count response per option: { questionId, question, type: 'count', optionKey, answer: <number> }
      //
      // Requirement: rejected/rework totals must be calculated from numeric counts entered
      // for the selected options, not just number of selections.

      const normalizeAnswerValues = (val) => {
        if (Array.isArray(val)) return val.map(String).filter(Boolean);
        if (val === null || val === undefined) return [];
        const s = String(val).trim();
        return s ? [s] : [];
      };

      let overall = 0;
      const perQuestion = {};

      // Build: for each question, track which options were selected and their entered counts.
      const selectedByQuestion = {};
      const countsByQuestionOption = {};
      const directLeafCountsByQuestion = {};
      const freeFormCountsByQuestion = {};
      const missingReasonDetails = [];

      for (const r of responses || []) {
        const qKey = String(r?.questionId || r?.question || 'unknown');
        const type = String(r?.type || 'text').toLowerCase();

        if (type === 'count') {
          const optionKey = String(r?.optionKey || '').trim();
          if (!optionKey) continue;
          const countVal = Math.max(0, Number(r?.answer) || 0);
          if (optionKey === '__response__') {
            if (countVal > 0 && !String(r?.defectDetail || r?.question || '').trim()) {
              missingReasonDetails.push({
                question: r?.question || qKey,
                optionKey
              });
            }
            freeFormCountsByQuestion[qKey] = (freeFormCountsByQuestion[qKey] || 0) + countVal;
            continue;
          }
          if (!countsByQuestionOption[qKey]) countsByQuestionOption[qKey] = {};
          countsByQuestionOption[qKey][optionKey] = {
            count: countVal,
            defectDetail: String(r?.defectDetail || r?.defectType || r?.question || '').trim(),
            assemblyProcess: String(r?.assemblyProcess || '').trim(),
            partDetails: String(r?.partDetails || '').trim(),
            defectType: String(r?.defectType || r?.defectDetail || r?.question || '').trim(),
            subQuestion: String(r?.subQuestion || '').trim(),
            subOption: String(r?.subOption || '').trim()
          };
          if (r?.isLeafAnswer) {
            directLeafCountsByQuestion[qKey] = (directLeafCountsByQuestion[qKey] || 0) + countVal;
          }
          continue;
        }

        // Selection-bearing responses
        const selectedVals = normalizeAnswerValues(r?.answer);
        if (!selectedByQuestion[qKey]) selectedByQuestion[qKey] = new Set();
        for (const v of selectedVals) selectedByQuestion[qKey].add(v);
      }

      // Sum counts only for selected options.
      for (const [qKey, selectedSet] of Object.entries(selectedByQuestion)) {
        let qSum = 0;
        const countsForQ = countsByQuestionOption[qKey] || {};
        for (const opt of selectedSet) {
          const countEntry = countsForQ[opt] || {};
          const c = Math.max(0, Number(countEntry.count) || 0);
          if (c > 0 && !countEntry.defectDetail) {
            missingReasonDetails.push({
              question: qKey,
              optionKey: opt
            });
          }
          qSum += c;
        }
        overall += qSum;
        perQuestion[qKey] = qSum;
      }

      // Single-option leaf questions render a direct count input without a checkbox/radio
      // selection row, so count those when there is no selection record for that question.
      for (const [qKey, count] of Object.entries(directLeafCountsByQuestion)) {
        if (selectedByQuestion[qKey]) continue;
        const c = Math.max(0, Number(count) || 0);
        overall += c;
        perQuestion[qKey] = (perQuestion[qKey] || 0) + c;
      }

      for (const [qKey, count] of Object.entries(freeFormCountsByQuestion)) {
        const c = Math.max(0, Number(count) || 0);
        overall += c;
        perQuestion[qKey] = (perQuestion[qKey] || 0) + c;
      }

      return { overall, perQuestion, missingReasonDetails };
    };

    const derivedAccepted = deriveChoiceCountsFromResponses(inspectionFormResponses);
    const derivedRejected = deriveChoiceCountsFromResponses(rejectionFormResponses);
    const derivedRework = deriveChoiceCountsFromResponses(reworkFormResponses);

    const counts = {
      accepted: derivedAccepted.overall || toCount(acceptedCount),
      rejected: derivedRejected.overall || toCount(rejectedCount),
      rework: derivedRework.overall || toCount(reworkCount)
    };

    if (derivedRejected.missingReasonDetails.length) {
      return res.status(400).json({ message: 'Enter a reject count for the selected reason details' });
    }
    if (derivedRework.missingReasonDetails.length) {
      return res.status(400).json({ message: 'Enter a rework count for the selected reason details' });
    }
    if (derivedAccepted.missingReasonDetails.length) {
      return res.status(400).json({ message: 'Enter an accepted count for the selected details' });
    }

    const total = counts.accepted + counts.rejected + counts.rework;

    const qrCode = await QRCode.findOne({ code, ...(batchNo ? { batchNo } : {}) }).sort({ updatedAt: -1 });
    const { product, stages } = await resolveProductContext(code, { finalStagesOnly: Boolean(finalStage) });
    const resolvedProductId = product?._id || productId;
    const rolePermission = await getEmployeeRolePermission(req.user, resolvedProductId, Boolean(finalStage));
    if (
      isRoleScopedWorker(req.user)
      && (!rolePermission?.allowed
        || (rolePermission.stageNumbers.length && !rolePermission.stageNumbers.includes(stageNumber)))
    ) {
      const roleLabel = finalStage ? 'final stage role' : 'assigned role';
      return res.status(403).json({ message: `This product stage is not assigned to your ${roleLabel}` });
    }
    const isOpenIntakeStage = Number(stageNumber) === 1;
    const hasStageQueue = !finalStage && await ProductStage.exists({ productId: resolvedProductId, stageNumber });
    const availableCount = hasStageQueue
      ? await getAvailableCountForStage([code], stageNumber)
      : Number(qrCode?.quantity || 0);
    if (total <= 0) return res.status(400).json({ message: 'Enter at least one processed item' });
    if (!finalStage && !isOpenIntakeStage && total > availableCount) {
      return res.status(400).json({ message: 'Quantity breakdown cannot exceed available item count' });
    }
    const stage = getStageByNumber(stages, stageNumber);
    if (finalStage && Number(stage?.stageNumber) !== stageNumber) {
      return res.status(400).json({ message: 'This final stage is not configured for the product' });
    }
    const reportClassification = getInspectionClassification({
      productionLine,
      reportType,
      processKey,
      processName,
      partKey,
      partName,
      productName: productName || product?.productName || code,
      code,
      partDescription: product?.description || product?.productName || '',
      stageName: stageName || stage?.stageName || `Stage ${stageNumber}`
    });

    // --- Production-stage mutations (skip for final stages) ---
    if (!finalStage) {
    // Update ProductStage counters based on submitted counts.
    // Keep QR logic only for trace/movement; ProductStage becomes source of truth for stage review stats.
    // NOTE: availableQuantity is expected to be initialized when ProductStage rows are created.
    // If not found, create it with sane defaults.
    // Ensure ProductStage row exists for this product+stage
    const productStage = await ProductStage.findOneAndUpdate(
      {
        productId: resolvedProductId,
        stageNumber
      },
      {
        $setOnInsert: {
          productId: resolvedProductId,

          code,
          stageNumber,
          stageName: stage?.stageName || `Stage ${stageNumber}`,
          availableQuantity: isOpenIntakeStage ? 0 : availableCount,
          acceptedCount: 0,
          rejectedCount: 0,
          reworkCount: 0,
          pendingCount: isOpenIntakeStage ? 0 : availableCount
        }
      },
      { new: true, upsert: true }
    );

    // Recalculate pending based on counters.
    const nextAccepted = Number(productStage.acceptedCount || 0) + counts.accepted;
    const nextRejected = Number(productStage.rejectedCount || 0) + counts.rejected;
    const nextRework = Number(productStage.reworkCount || 0) + counts.rework;
    // All submitted outcomes leave the active queue. Only accepted units move
    // forward; rejected and rework remain recorded in logs and stage statistics.
    const currentPending = Number.isFinite(Number(productStage.pendingCount))
      ? Number(productStage.pendingCount)
      : availableCount;
    const nextPending = isOpenIntakeStage
      ? 0
      : Math.max(currentPending - total, 0);
    const nextAvailableQuantity = isOpenIntakeStage
      ? Number(productStage.availableQuantity || 0) + total
      : Number(productStage.availableQuantity || availableCount || 0);

    await ProductStage.updateOne(
      {
        _id: productStage._id
      },
      {
        $set: {
          acceptedCount: nextAccepted,
          rejectedCount: nextRejected,
          reworkCount: nextRework,
          availableQuantity: nextAvailableQuantity,
          pendingCount: nextPending
        }
      }
    );

    await ProcessingStage.findOneAndUpdate(
      {
        code,
        stageNumber,
        $or: [{ qrId: { $exists: false } }, { qrId: null }]
      },
      {
        $set: {
          code,
          stageNumber,
          stageName: stage?.stageName || `Stage ${stageNumber}`,
          inputQuantity: nextAvailableQuantity,
          acceptedQuantity: nextAccepted,
          rejectedQuantity: nextRejected,
          reworkQuantity: nextRework,
          outputQuantity: nextAccepted,
          status: nextPending > 0 ? 'in_progress' : 'completed',
          operator: getEmployeeName(req.user)
        }
      },
      { new: true, upsert: true }
    );
    } // end !finalStage production mutations

    const scanLog = {
      qrCode: qrCode?._id,
      qrId: qrCode?.qrId || `${code}-${batchNo || 'batch'}`,
      itemId: qrCode?.qrId || '',
      employee: req.user._id,
      employeeName: getEmployeeName(req.user),
      productName: productName || product?.productName || code,
      code,
      batchNo,
      partDescription: product?.description || product?.productName || '',
      ...reportClassification,
      stageNumber,
      stageName: stageName || stage?.stageName || `Stage ${stageNumber}`,
      status: counts.rejected > 0 ? 'REJECTED' : counts.rework > 0 ? 'REWORK' : 'ACCEPTED',
      actionTaken: 'BATCH_SUBMIT',
      remarks: String(remarks || '').trim(),
      location: stageName || stage?.stageName || `Stage ${stageNumber}`,
      metadata: {
        acceptedCount: counts.accepted,
        rejectedCount: counts.rejected,
        reworkCount: counts.rework
      }
    };

    const inspectionResponse = {

      qrCode: qrCode?._id,
      productId: resolvedProductId,

      qrId: qrCode?.qrId || `${code}-${batchNo || 'batch'}`,
      itemId: '',
      employee: req.user._id,
      employeeName: getEmployeeName(req.user),
      productName: productName || product?.productName || code,
      code,
      batchNo,
      partDescription: product?.description || product?.productName || '',
      ...reportClassification,
      stageNumber,
      stageName: stageName || stage?.stageName || `Stage ${stageNumber}`,
      formId: `stage-${stageNumber}`,
      formName: `${stageName || stage?.stageName || `Stage ${stageNumber}`} Inspection`,
      inspectionResult: counts.rejected > 0 ? 'REJECTED' : counts.rework > 0 ? 'REWORK' : 'ACCEPTED',
      acceptedCount: counts.accepted,
      rejectedCount: counts.rejected,
      reworkCount: counts.rework,
      responses: inspectionFormResponses,
      rejectionFormResponses,
      reworkFormResponses,
      remarks: String(remarks || '').trim(),
      finalStage: Boolean(finalStage),
      movement: {
        type: 'NONE',
        fromStageNumber: stageNumber,
        fromStageName: stageName || stage?.stageName,
        toStageNumber: stageNumber,
        toStageName: stageName || stage?.stageName
      }
    };

    if (finalStage) {
      const responseDoc = await mongoose.connection.transaction(async (session) => {
        const pendingCount = await getAvailableCountForStage([code], stageNumber, session);
        if (total > pendingCount) return null;

        await ProductStage.updateOne(
          { productId: resolvedProductId, stageNumber },
          {
            $setOnInsert: { code, stageName: stage.stageName, availableQuantity: pendingCount },
            $set: { pendingCount: pendingCount - total },
            $inc: { acceptedCount: counts.accepted, rejectedCount: counts.rejected, reworkCount: counts.rework }
          },
          { upsert: true, session }
        );
        await InspectionScanLog.create([scanLog], { session });
        const [savedResponse] = await InspectionFormResponse.create([inspectionResponse], { session });
        return savedResponse;
      });
      if (!responseDoc) {
        return res.status(400).json({ message: 'Quantity breakdown cannot exceed available item count' });
      }
      return res.status(201).json({ message: 'Batch inspection submitted', response: responseDoc });
    }

    await InspectionScanLog.create(scanLog);
    const responseDoc = await InspectionFormResponse.create(inspectionResponse);

    // Stage movement for batch (production stages only):
    // - Use only accepted/rejected/rework counts (not QR generator "quantity" notion).
    // - Select exactly N QRCode documents currently at this stage and apply transitions.
    if (!finalStage) {
    const currentStageIndex = stages.findIndex((s) => Number(s.stageNumber) === Number(stageNumber));
    const nextStage = currentStageIndex >= 0 ? stages[currentStageIndex + 1] : null;

    const candidateQrs = await QRCode.find({
      code,
      ...(batchNo ? { batchNo } : {}),
      currentStage: stageNumber
    })
      .sort({ createdAt: 1 });

    // ProductStage owns batch quantities. QR movement is only valid when the
    // product really has one QR document per physical unit.
    const hasUnitLevelQrs = candidateQrs.length >= total
      && candidateQrs.slice(0, total).every((item) => Number(item.quantity || 1) === 1);
    const qrsPool = hasUnitLevelQrs ? candidateQrs.slice(0, total) : [];

    const acceptedQrs = qrsPool.slice(0, counts.accepted);
    const rejectedQrs = qrsPool.slice(counts.accepted, counts.accepted + counts.rejected);
    const reworkQrs = qrsPool.slice(counts.accepted + counts.rejected, counts.accepted + counts.rejected + counts.rework);

    const operatorName = getEmployeeName(req.user);

    // Move accepted to next stage (if exists), else mark as accepted at current stage (final stage)
    if (counts.accepted > 0 && nextStage) {
      // Update unit-level QR codes when they exist. Batch quantities move via
      // ProductStage below and must not move an entire aggregate QR document.
      if (acceptedQrs.length) {
        await QRCode.updateMany(
          { _id: { $in: acceptedQrs.map((q) => q._id) } },
          { $set: { currentStage: nextStage.stageNumber, status: 'processing' } }
        );
      }

      // 2) Queue counters: accepted items are now *arrived for processing* in next stage,
      // but they should not be counted as 'accepted' at the next stage yet.
      await ProductStage.findOneAndUpdate(
        {
          productId: resolvedProductId,
          stageNumber: nextStage.stageNumber
        },
        {
          $setOnInsert: {
            productId: resolvedProductId,
            code,
           stageNumber: nextStage.stageNumber,
           stageName: nextStage.stageName || `Stage ${nextStage.stageNumber}`,
            acceptedCount: 0,
            rejectedCount: 0,
            reworkCount: 0
          },
          $inc: {
            availableQuantity: counts.accepted,
            pendingCount: counts.accepted
          }
        },
        { new: true, upsert: true }
      );

      // 3) Ensure ProcessingStage row exists for the next stage and increment input quantity.
      await ProcessingStage.findOneAndUpdate(
        {
          code,
          stageNumber: nextStage.stageNumber,
          $or: [{ qrId: { $exists: false } }, { qrId: null }]
        },
        {
          $setOnInsert: {
            code,
            stageNumber: nextStage.stageNumber,
            stageName: nextStage.stageName || `Stage ${nextStage.stageNumber}`,
            outputQuantity: 0,
            acceptedQuantity: 0,
            rejectedQuantity: 0,
            reworkQuantity: 0,
            status: 'pending'
          },
          $inc: {
            inputQuantity: counts.accepted,
            // accepted/rejected/rework remain unchanged at this moment
          },
          $set: {
            operator: operatorName
          }
        },
        { new: true, upsert: true }
      );

      for (const qrCodeItem of acceptedQrs) {
        // Mark processed/validated at the current stage
        const processingStage = await ensureProcessingStage({ qrCode: qrCodeItem, stage, operatorName });
        processingStage.reviewStatus = 'accepted';
        processingStage.status = 'completed';
        processingStage.rejectionReason = '';
        processingStage.validatedBy = operatorName;
        processingStage.operator = operatorName;
        processingStage.validated = true;
        await processingStage.save();

        await StageMovementLog.create({
          qrCode: qrCodeItem._id,
          qrId: qrCodeItem.qrId,
          itemId: qrCodeItem.qrId,
          code: qrCodeItem.code,
          batchNo: qrCodeItem.batchNo || '',
          productName: product?.productName || qrCodeItem.code,
          employee: req.user._id,
          employeeName: operatorName,
          fromStageNumber: stageNumber,
          fromStageName: stage.stageName,
          toStageNumber: nextStage.stageNumber,
          toStageName: nextStage.stageName,
          movementType: 'FORWARD',
          remarks: String(remarks || '')
        });

        // Ensure stage row exists for the QR at the next stage (will be reviewed later)
        await ensureProcessingStage({ qrCode: qrCodeItem, stage: nextStage, operatorName });
      }
    } else if (acceptedQrs.length) {
      // Final stage accepted: keep in same stage but update status.
      await QRCode.updateMany(
        { _id: { $in: acceptedQrs.map((q) => q._id) } },
        { $set: { status: 'accepted', currentStage: stageNumber } }
      );

      for (const qrCodeItem of acceptedQrs) {
        const processingStage = await ensureProcessingStage({ qrCode: qrCodeItem, stage, operatorName });
        processingStage.reviewStatus = 'accepted';
        processingStage.status = 'completed';
        processingStage.rejectionReason = '';
        processingStage.validatedBy = operatorName;
        processingStage.operator = operatorName;
        processingStage.validated = true;
        await processingStage.save();
      }
    }

    // Apply rejected (stay in same stage)
    for (const qrCodeItem of rejectedQrs) {
      await QRCode.updateOne(
        { _id: qrCodeItem._id },
        { $set: { status: 'rejected', currentStage: stageNumber } }
      );

      const processingStage = await ensureProcessingStage({ qrCode: qrCodeItem, stage, operatorName });
      processingStage.reviewStatus = 'rejected';
      processingStage.status = 'completed';
      processingStage.rejectionReason = String(remarks || '');
      processingStage.validatedBy = operatorName;
      processingStage.operator = operatorName;
      processingStage.validated = true;
      await processingStage.save();
    }

    // Apply rework (stay in same stage unless your product flow decides otherwise)
    for (const qrCodeItem of reworkQrs) {
      await QRCode.updateOne(
        { _id: qrCodeItem._id },
        { $set: { status: 'rework', currentStage: stageNumber } }
      );

      const processingStage = await ensureProcessingStage({ qrCode: qrCodeItem, stage, operatorName });
      processingStage.reviewStatus = 'rework';
      processingStage.status = 'completed';
      processingStage.rejectionReason = String(remarks || '');
      processingStage.validatedBy = operatorName;
      processingStage.operator = operatorName;
      processingStage.validated = true;
      await processingStage.save();
    }

    // Safety net: ensure every QR we selected from the current qrsPool is updated,
    // preventing employee portal from picking an old "latest" QR stuck in Stage 1.
    // Safety net: ensure every QR we selected from the current qrsPool is updated.
    // This prevents the employee portal from displaying a stale QR as the "latest" one (stuck on Stage 1).
    const selectedQrIds = [...acceptedQrs, ...rejectedQrs, ...reworkQrs].map((q) => q._id);
    if (selectedQrIds.length) {
      await QRCode.updateMany(
        { _id: { $in: selectedQrIds } },
        {
          $set: {
            currentStage: nextStage ? nextStage.stageNumber : stageNumber
          }
        }
      );

      if (acceptedQrs.length && nextStage) {
        await QRCode.updateMany(
          { _id: { $in: acceptedQrs.map((q) => q._id) } },
          { $set: { status: 'processing' } }
        );
      }

      if (rejectedQrs.length) {
        await QRCode.updateMany(
          { _id: { $in: rejectedQrs.map((q) => q._id) } },
          { $set: { status: 'rejected', currentStage: stageNumber } }
        );
      }

      if (reworkQrs.length) {
        await QRCode.updateMany(
          { _id: { $in: reworkQrs.map((q) => q._id) } },
          { $set: { status: 'rework', currentStage: stageNumber } }
        );
      }
    }
    } // end !finalStage QR movement

    res.status(201).json({ message: 'Batch inspection submitted', response: responseDoc });
  } catch (error) {
    console.error('[inspection submitBatchInspectionResponse] Failed after submit:', error);
    res.status(500).json({ error: error.message });
  }
};

exports.submitInspection = async (req, res) => {
  try {
    const {
      qrId,
      inspectionResult: rawInspectionResult,
      movementType: rawMovementType = 'NONE',
      responses = [],
      remarks = '',
      formId,
      formName
    } = req.body;
    const inspectionResult = normalizeInspectionResult(rawInspectionResult);
    const movementType = normalizeMovementType(rawMovementType);

    if (!qrId) return res.status(400).json({ message: 'qrId is required' });
    if (!['ACCEPTED', 'REJECTED', 'REWORK'].includes(inspectionResult)) {
      return res.status(400).json({ message: 'Inspection result is required' });
    }
    if (!['NONE', 'FORWARD', 'BACKWARD'].includes(movementType)) {
      return res.status(400).json({ message: 'Invalid movement type' });
    }
    if (movementType === 'BACKWARD' && !String(remarks).trim()) {
      return res.status(400).json({ message: 'Remarks are required for backward movement' });
    }

    const qrCode = await QRCode.findOne({ qrId });
    if (!qrCode) return res.status(404).json({ message: 'QR code not found' });

    const { product, stages } = await resolveProductContext(qrCode.code);
    const currentStageNumber = qrCode.currentStage > 0 ? qrCode.currentStage : stages[0]?.stageNumber || 1;
    const currentStage = getStageByNumber(stages, currentStageNumber);
    const reportClassification = getInspectionClassification({
      ...currentStage,
      productName: product?.productName || qrCode.code,
      code: qrCode.code,
      partDescription: product?.description || product?.productName || '',
      stageName: currentStage.stageName,
      formName
    });
    const currentIndex = stages.findIndex((stage) => Number(stage.stageNumber) === Number(currentStage.stageNumber));
    const access = validateEmployeeStageAccess({ employee: req.user, currentStage, stages });

    if (!access.allowed) {
      return res.status(403).json(access.response);
    }

    let toStage = currentStage;
    let effectiveMovementType = movementType;

    if (inspectionResult === 'ACCEPTED' && movementType === 'NONE' && currentIndex < stages.length - 1) {
      effectiveMovementType = 'FORWARD';
    }

    if (effectiveMovementType === 'FORWARD') {
      if (currentIndex >= stages.length - 1) {
        return res.status(400).json({ message: 'Product is already at the final stage' });
      }
      toStage = stages[currentIndex + 1];
    }
    if (effectiveMovementType === 'BACKWARD') {
      if (currentIndex <= 0) {
        return res.status(400).json({ message: 'Product is already at the first stage' });
      }
      toStage = stages[currentIndex - 1];
    }

    const processingStage = await ensureProcessingStage({
      qrCode,
      stage: currentStage,
      operatorName: getEmployeeName(req.user)
    });

    processingStage.reviewStatus = inspectionResult.toLowerCase();
    const responseSummary = summarizeResponses(responses);
    const itemRemarks = String(remarks || '').trim();

    processingStage.reviewAnswers = responses.reduce((acc, item) => {
      acc[item.questionId || item.question] = item.answer;
      return acc;
    }, {});
    processingStage.rejectionReason = ['REJECTED', 'REWORK'].includes(inspectionResult) ? itemRemarks || responseSummary : '';
    processingStage.validatedBy = getEmployeeName(req.user);
    processingStage.operator = getEmployeeName(req.user);
    processingStage.status = inspectionResult === 'ACCEPTED' ? 'validated' : 'completed';
    await processingStage.save();

    if (effectiveMovementType === 'FORWARD' || effectiveMovementType === 'BACKWARD') {
      await StageMovementLog.create({
        qrCode: qrCode._id,
        qrId: qrCode.qrId,
        itemId: qrCode.qrId,
        code: qrCode.code,
        batchNo: qrCode.batchNo || '',
        productName: product?.productName || qrCode.code,
        employee: req.user._id,
        employeeName: getEmployeeName(req.user),
        fromStageNumber: currentStage.stageNumber,
        fromStageName: currentStage.stageName,
        toStageNumber: toStage.stageNumber,
        toStageName: toStage.stageName,
        movementType: effectiveMovementType,
        remarks: itemRemarks
      });

      qrCode.currentStage = toStage.stageNumber;
      qrCode.status = 'processing';

      if (effectiveMovementType === 'FORWARD') {
        await ensureProcessingStage({
          qrCode,
          stage: toStage,
          operatorName: getEmployeeName(req.user)
        });
      }
    }

    if (inspectionResult === 'ACCEPTED' && currentIndex >= stages.length - 1) {
      qrCode.status = 'completed';
    } else if (effectiveMovementType === 'FORWARD') {
      qrCode.status = 'processing';
    } else {
      qrCode.status = inspectionResult.toLowerCase();
    }
    await qrCode.save();

    const responseDoc = await InspectionFormResponse.create({
      qrCode: qrCode._id,
      qrId: qrCode.qrId,
      itemId: qrCode.qrId,
      employee: req.user._id,
      employeeName: getEmployeeName(req.user),
      productName: product?.productName || qrCode.code,
      code: qrCode.code,
      batchNo: qrCode.batchNo || '',
      partDescription: product?.description || product?.productName || '',
      ...reportClassification,
      stageNumber: currentStage.stageNumber,
      stageName: currentStage.stageName,
      formId: formId || `stage-${currentStage.stageNumber}`,
      formName: formName || `${currentStage.stageName} Inspection`,
      inspectionResult,
      responses,
      remarks: itemRemarks,
      movement: {
        type: effectiveMovementType,
        fromStageNumber: currentStage.stageNumber,
        fromStageName: currentStage.stageName,
        toStageNumber: toStage.stageNumber,
        toStageName: toStage.stageName
      }
    });

    await InspectionScanLog.create({
      qrCode: qrCode._id,
      qrId: qrCode.qrId,
      itemId: qrCode.qrId,
      employee: req.user._id,
      employeeName: getEmployeeName(req.user),
      productName: product?.productName || qrCode.code,
      code: qrCode.code,
      partDescription: product?.description || product?.productName || '',
      stageNumber: currentStage.stageNumber,
      stageName: currentStage.stageName,
      status: inspectionResult,
      actionTaken: effectiveMovementType === 'NONE' ? inspectionResult : `${inspectionResult}_${effectiveMovementType}`,
      remarks: itemRemarks,
      location: toStage.stageName
    });

    res.status(201).json({ message: 'Inspection submitted', response: responseDoc });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.submitEmployeeInspectionResponse = async (req, res) => {
  // Batch path: keep existing behavior.
  if (
    req.body.acceptedCount !== undefined ||
    req.body.rejectedCount !== undefined ||
    req.body.reworkCount !== undefined
  ) {
    return exports.submitBatchInspectionResponse(req, res);
  }

  // Normalise common frontend payload shapes into what submitInspection expects:
  // - qrId
  // - inspectionResult: ACCEPTED|REJECTED|REWORK
  // - movementType: NONE|FORWARD|BACKWARD
  // - responses: [{ questionId/question, answer }]
  // - remarks
  //
  // Important: do NOT blindly overwrite req.body if frontend already sent the correct keys.
  const {
    itemId,
    qrId,
    selectedStatus,
    inspectionResult,
    movementType,
    selectedMovementType,
    remarks,
    formResponses,
    responses,
    formId,
    formName
  } = req.body || {};

  req.body = {
    ...req.body,
    qrId: qrId || itemId,
    inspectionResult: inspectionResult || selectedStatus,
    movementType: movementType || selectedMovementType || 'NONE',
    remarks: remarks ?? req.body?.remarks ?? '',
    responses: formResponses || responses || [],
    formId: formId,
    formName: formName
  };

  // Reuse existing submitInspection implementation.
  return exports.submitInspection(req, res);
};

exports.getProductHistoryByItem = async (req, res) => {
  try {
    const { itemId } = req.params;
    const qrCode = await QRCode.findOne({
      ...tenantDealerFilter(req.user),
      $or: [{ qrId: itemId }, { code: itemId }, { batchNo: itemId }]
    });
    if (!qrCode) return res.status(404).json({ message: 'Product item not found' });
    req.params.id = qrCode.qrId;
    return exports.getTraceability(req, res);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getDashboard = async (req, res) => {
  try {
    const { start, end } = todayRange();
    const employee = req.user._id;

    const [scans, responses, movements, recentActivity] = await Promise.all([
      InspectionScanLog.countDocuments({ employee, createdAt: { $gte: start, $lt: end } }),
      InspectionFormResponse.find({ employee, submittedAt: { $gte: start, $lt: end } }),
      StageMovementLog.find({ employee, movedAt: { $gte: start, $lt: end } }),
      InspectionScanLog.find({ employee }).sort({ createdAt: -1 }).limit(10)
    ]);

    res.json({
      today: {
        totalScans: scans,
        accepted: responses.reduce((sum, item) => sum + (item.acceptedCount || (item.inspectionResult === 'ACCEPTED' ? 1 : 0)), 0),
        rejected: responses.reduce((sum, item) => sum + (item.rejectedCount || (item.inspectionResult === 'REJECTED' ? 1 : 0)), 0),
        rework: responses.reduce((sum, item) => sum + (item.reworkCount || (item.inspectionResult === 'REWORK' ? 1 : 0)), 0),
        productsProcessedToday: responses.reduce((sum, item) => sum + (item.acceptedCount || 0) + (item.rejectedCount || 0) + (item.reworkCount || 0), 0) || responses.length,
        pendingReviews: Math.max(scans - responses.length, 0),
        forwardedToNextStage: movements.filter((item) => item.movementType === 'FORWARD').length,
        sentBackToPreviousStage: movements.filter((item) => item.movementType === 'BACKWARD').length
      },
      recentActivity
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getScanLogs = async (req, res) => {
  try {
    const { search = '', page = 1, limit = 20 } = req.query;

    // Only show scans for the logged-in employee.
    // Aggregation does not cast ObjectId strings, so match both forms.
    const employeeMatch = employeeIdMatch(req.user._id);

    const searchMatch = search
      ? {
          $or: [
            { code: { $regex: search, $options: 'i' } },
            { productName: { $regex: search, $options: 'i' } },
            { partDescription: { $regex: search, $options: 'i' } }
          ]
        }
      : {};

    const matchStages = [employeeMatch];
    if (Object.keys(searchMatch).length) matchStages.push(searchMatch);

    const grouped = await InspectionScanLog.aggregate([
      { $match: { $and: matchStages } },

      // Ensure "latest" is deterministic
      { $sort: { updatedAt: -1 } },
      {
        $group: {
          // Group by productName; we will also expose code (QR code) separately.
          _id: '$productName',
          productName: { $first: '$productName' },
          code: { $first: '$code' },
          partDescription: { $first: '$partDescription' },
          currentStage: { $first: '$stageName' },
          lastAction: { $first: '$actionTaken' },
          lastUpdated: { $first: '$updatedAt' }
        }
      },

      { $sort: { lastUpdated: -1 } },
      { $skip: (Number(page) - 1) * Number(limit) },
      { $limit: Number(limit) }
    ]);

    const rows = await Promise.all(
      grouped.map(async (row) => {
        // Build metrics using the underlying QRCode.code values.
        const relatedCodes = await InspectionScanLog.distinct('code', {
          ...employeeMatch,
          productName: row.productName
        });


        const [totalIdealProductCount, acceptedCount, rejectedCount, reworkCount] = await Promise.all([
          QRCode.countDocuments({ code: { $in: relatedCodes }, ...tenantDealerFilter(req.user) }),
          InspectionFormResponse.aggregate([
            { $match: { code: { $in: relatedCodes }, ...employeeMatch } },
            { $group: { _id: null, count: { $sum: '$acceptedCount' } } }
          ]),
          InspectionFormResponse.aggregate([
            { $match: { code: { $in: relatedCodes }, ...employeeMatch } },
            { $group: { _id: null, count: { $sum: '$rejectedCount' } } }
          ]),
          InspectionFormResponse.aggregate([
            { $match: { code: { $in: relatedCodes }, ...employeeMatch } },
            { $group: { _id: null, count: { $sum: '$reworkCount' } } }
          ])
        ]);

        const acceptedItems = acceptedCount[0]?.count || 0;
        const rejectedItems = rejectedCount[0]?.count || 0;
        const reworkItems = reworkCount[0]?.count || 0;

        return {
          // Keep frontend compatibility:
          // - UI column "Code" will show code compatibility value
          // - UI "Part Description" shows partDescription
          // - Add productName for future UI improvements
          ...row,
          productName: row.productName || '',
          totalIdealProductCount,
          acceptedCount: acceptedItems,
          rejectedCount: rejectedItems,
          reworkCount: reworkItems,
          pendingCount: Math.max(
            totalIdealProductCount - acceptedItems - rejectedItems - reworkItems,
            0
          )
        };
      })
    );

    const detailMatch = {
      ...employeeMatch,
      ...(search
        ? {
            $or: [
              { code: { $regex: search, $options: 'i' } },
              { productName: { $regex: search, $options: 'i' } },
              { partDescription: { $regex: search, $options: 'i' } },
              { stageName: { $regex: search, $options: 'i' } }
            ]
          }
        : {})
    };
    const detailRows = await InspectionFormResponse.find(detailMatch)
      .sort({ submittedAt: 1, createdAt: 1 })
      .lean();
    const acceptedBeforeByStage = new Map();
    const details = detailRows.map((item) => {
      const key = `${item.code}::${item.stageNumber}`;
      const previousAcceptedCount = acceptedBeforeByStage.get(key) || 0;
      acceptedBeforeByStage.set(key, previousAcceptedCount + Number(item.acceptedCount || 0));
      return { ...item, previousAcceptedCount };
    }).reverse().slice(0, Number(limit) * 5);


    res.json({
      success: true,
      logs: rows,
      rows,
      details,
      page: Number(page),
      limit: Number(limit)
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getTraceability = async (req, res) => {
  try {
    const id = req.params.id;
    const qrCode = await QRCode.findOne({
      ...tenantDealerFilter(req.user),
      $or: [{ _id: id.match(/^[a-f\d]{24}$/i) ? id : undefined }, { qrId: id }, { code: id }]
    });
    const code = qrCode?.code || id;
    const responseQuery = await scopedInspectionResponseQuery(req.user, { code });

    const [productContext, scanLogs, responses, movements, qrCodes] = await Promise.all([
      resolveProductContext(code),
      InspectionScanLog.find(responseQuery).sort({ createdAt: 1 }),
      InspectionFormResponse.find(responseQuery).sort({ submittedAt: 1 }),
      StageMovementLog.find(responseQuery).sort({ movedAt: 1 }),
      QRCode.find({ code, ...tenantDealerFilter(req.user) }).sort({ createdAt: 1 })
    ]);

    res.json({
      product: productContext.product,
      stages: productContext.stages,
      qrCodes,
      scanLogs,
      responses,
      movements
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getAdminResponses = async (req, res) => {
  try {
    const { search = '', result = '', stage = '' } = req.query;
    const query = await scopedInspectionResponseQuery(req.user, {});
    if (search) {
      addAndCondition(query, {
        $or: [
        { code: { $regex: search, $options: 'i' } },
        { productName: { $regex: search, $options: 'i' } },
        { employeeName: { $regex: search, $options: 'i' } }
        ]
      });
    }
    if (result) query.inspectionResult = result;
    if (stage) query.stageNumber = Number(stage);

    const responses = await InspectionFormResponse.find(query).sort({ submittedAt: -1 }).limit(200).lean();
    const enrichedResponses = await Promise.all(responses.map(async (response) => {
      const qrCode = response.qrCode
        ? await QRCode.findOne({ _id: response.qrCode, ...tenantDealerFilter(req.user) }).lean()
        : await QRCode.findOne({ qrId: response.qrId, ...tenantDealerFilter(req.user) }).lean();
      const product = await getProductWithCategoryForResponse(response, qrCode, req.user);
      const category = product?.category;
      const categoryId = category?._id ? String(category._id) : '';
      const categoryName = category?.name || '';

      if (!qrCode) {
        return {
          ...response,
          categoryId,
          categoryName,
          currentStageNumber: response.stageNumber,
          currentStageName: response.stageName
        };
      }

      const { stages } = await resolveProductContext(qrCode.code);
      const finalStageNumber = Number(stages[stages.length - 1]?.stageNumber || 1);
      const currentStageNumber = Number(qrCode.currentStage || stages[0]?.stageNumber || 1);
      const currentStage = getStageByNumber(stages, currentStageNumber);
      const isCompleted = qrCode.status === 'completed' || (qrCode.status === 'accepted' && currentStageNumber >= finalStageNumber);

      return {
        ...response,
        categoryId,
        categoryName,
        currentStageNumber,
        currentStageName: isCompleted ? 'Completed' : stageLabel(currentStageNumber, currentStage),
        itemStatus: qrCode.status || 'generated'
      };
    }));
    const totalResponses = await InspectionFormResponse.countDocuments(query);
    const analyticsRows = await InspectionFormResponse.aggregate([
      { $match: query },
      {
        $group: {
          _id: null,
          acceptedItems: { $sum: '$acceptedCount' },
          rejectedItems: { $sum: '$rejectedCount' },
          reworkItems: { $sum: '$reworkCount' },
          acceptedResponses: { $sum: { $cond: [{ $eq: ['$inspectionResult', 'ACCEPTED'] }, 1, 0] } },
          rejectedResponses: { $sum: { $cond: [{ $eq: ['$inspectionResult', 'REJECTED'] }, 1, 0] } },
          reworkResponses: { $sum: { $cond: [{ $eq: ['$inspectionResult', 'REWORK'] }, 1, 0] } }
        }
      }
    ]);

    const analytics = {
      totalResponses,
      acceptedResponses: 0,
      rejectedResponses: 0,
      reworkResponses: 0,
      acceptedItems: 0,
      rejectedItems: 0,
      reworkItems: 0
    };
    Object.assign(analytics, analyticsRows[0] || {});

    res.json({ responses: enrichedResponses, analytics });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getResponseById = async (req, res) => {
  try {
    const response = await InspectionFormResponse.findOne(await scopedInspectionResponseQuery(req.user, { _id: req.params.id }));
    if (!response) return res.status(404).json({ message: 'Response not found' });
    res.json(response);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getProductionAnalytics = async (req, res) => {
  try {
    const match = await scopedInspectionResponseQuery(req.user, {});
    const [totals, stageWise, productWise, employeeWise] = await Promise.all([
      InspectionFormResponse.aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            accepted: { $sum: '$acceptedCount' },
            rejected: { $sum: '$rejectedCount' },
            rework: { $sum: '$reworkCount' }
          }
        }
      ]),
      InspectionFormResponse.aggregate([
        { $match: match },
        {
          $group: {
            _id: '$stageName',
            accepted: { $sum: '$acceptedCount' },
            rejected: { $sum: '$rejectedCount' },
            rework: { $sum: '$reworkCount' }
          }
        },
        { $sort: { _id: 1 } }
      ]),
      InspectionFormResponse.aggregate([
        { $match: match },
        {
          $group: {
            _id: '$productName',
            accepted: { $sum: '$acceptedCount' },
            rejected: { $sum: '$rejectedCount' },
            rework: { $sum: '$reworkCount' }
          }
        },
        { $sort: { accepted: -1 } },
        { $limit: 10 }
      ]),
      InspectionFormResponse.aggregate([
        { $match: match },
        {
          $group: {
            _id: '$employeeName',
            accepted: { $sum: '$acceptedCount' },
            rejected: { $sum: '$rejectedCount' },
            rework: { $sum: '$reworkCount' }
          }
        },
        { $sort: { accepted: -1 } },
        { $limit: 10 }
      ])
    ]);
    const total = totals[0] || { accepted: 0, rejected: 0, rework: 0 };
    const processed = total.accepted + total.rejected + total.rework;
    res.json({
      totals: {
        ...total,
        acceptancePercent: processed ? Math.round((total.accepted / processed) * 100) : 0,
        rejectionPercent: processed ? Math.round((total.rejected / processed) * 100) : 0,
        reworkPercent: processed ? Math.round((total.rework / processed) * 100) : 0
      },
      stageWise,
      productWise,
      employeeWise
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getRejectionReport = async (req, res) => {
  try {
    const now = new Date();
    const month = Math.min(Math.max(Number(req.query.month) || now.getMonth() + 1, 1), 12);
    const year = Number(req.query.year) || now.getFullYear();
    const start = new Date(year, month - 1, 1);
    const end = new Date(year, month, 1);
    const daysInMonth = new Date(year, month, 0).getDate();

    const responses = await InspectionFormResponse.find(await scopedInspectionResponseQuery(req.user, {
      submittedAt: { $gte: start, $lt: end }
    }))
      .select('acceptedCount rejectedCount reworkCount rejectionFormResponses submittedAt')
      .lean();

    const makeDayTotals = () =>
      Array.from({ length: daysInMonth }, (_, index) => ({
        day: index + 1,
        output: 0,
        rejection: 0,
        rejectionPercent: 0
      }));

    const dayTotals = makeDayTotals();
    const rowMap = new Map();
    const totals = { output: 0, rejection: 0, rejectionPercent: 0 };

    const ensureRow = (detail) => {
      const key = String(detail || 'Unspecified rejection').trim() || 'Unspecified rejection';
      if (!rowMap.has(key)) {
        rowMap.set(key, {
          defectGroup: 'Rejection',
          rejectionDetails: key,
          days: makeDayTotals(),
          total: 0,
          totalPercent: 0
        });
      }
      return rowMap.get(key);
    };

    const getResponseCount = (answer) => {
      if (answer?.type !== 'count') return 0;
      return Math.max(0, Number(answer.answer) || 0);
    };

    for (const response of responses) {
      const accepted = Math.max(0, Number(response.acceptedCount) || 0);
      const rejected = Math.max(0, Number(response.rejectedCount) || 0);
      const rework = Math.max(0, Number(response.reworkCount) || 0);
      const output = accepted + rejected + rework;
      const dayIndex = Math.max(0, Math.min(daysInMonth - 1, new Date(response.submittedAt).getDate() - 1));

      dayTotals[dayIndex].output += output;
      dayTotals[dayIndex].rejection += rejected;
      totals.output += output;
      totals.rejection += rejected;

      const rejectionResponses = Array.isArray(response.rejectionFormResponses)
        ? response.rejectionFormResponses
        : [];

      for (const answer of rejectionResponses) {
        const count = getResponseCount(answer);
        if (!count) continue;
        const detail = answer.defectDetail || answer.optionKey || answer.question || 'Unspecified rejection';
        const row = ensureRow(detail);
        row.days[dayIndex].rejection += count;
        row.total += count;
      }
    }

    for (const day of dayTotals) {
      day.rejectionPercent = day.output ? Number(((day.rejection / day.output) * 100).toFixed(2)) : 0;
    }

    totals.rejectionPercent = totals.output ? Number(((totals.rejection / totals.output) * 100).toFixed(2)) : 0;

    const rows = Array.from(rowMap.values())
      .map((row) => ({
        ...row,
        totalPercent: totals.rejection ? Number(((row.total / totals.rejection) * 100).toFixed(2)) : 0
      }))
      .sort((a, b) => b.total - a.total || a.rejectionDetails.localeCompare(b.rejectionDetails));

    res.json({
      month,
      year,
      days: dayTotals,
      totals,
      rows
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getMisDashboard = async (req, res) => {
  try {
    const now = new Date();
    const month = Math.min(Math.max(Number(req.query.month) || now.getMonth() + 1, 1), 12);
    const year = Number(req.query.year) || now.getFullYear();
    const start = new Date(year, month - 1, 1);
    const end = new Date(year, month, 1);
    const daysInMonth = new Date(year, month, 0).getDate();

    const responses = await InspectionFormResponse.find(await scopedInspectionResponseQuery(req.user, {
      submittedAt: { $gte: start, $lt: end }
    }))
      .select([
        'productName', 'code', 'qrId', 'partDescription', 'productionLine', 'reportType',
        'processKey', 'processName', 'partKey', 'partName', 'stageNumber', 'stageName', 'formName',
        'acceptedCount', 'rejectedCount', 'reworkCount', 'finalStage', 'responses',
        'rejectionFormResponses', 'reworkFormResponses', 'submittedAt'
      ].join(' '))
      .lean();

    const makeDays = () => Array.from({ length: daysInMonth }, (_, index) => ({
      day: index + 1,
      accepted: 0,
      rejected: 0,
      rework: 0,
      ok: 0,
      notOk: 0,
      output: 0,
      rejection: 0,
      rejectionAndRework: 0,
      rejectionPercent: 0,
      rejectionAndReworkPercent: 0
    }));
    const reports = {};
    const productCodes = [...new Set(responses.map((response) => response.code).filter(Boolean))];
    const productsByCode = new Map((await Product.find({ code: { $in: productCodes }, ...tenantDealerFilter(req.user) })
      .select('code productName category subcategory')
      .populate('category', 'name')
      .populate('subcategory', 'name category')
      .lean()).map((product) => [product.code, product]));
    const responseProductNames = [
      ...new Set(responses.map((response) => response.productName).filter(Boolean))
    ];
    const configsByProductName = new Map((await ManufacturingConfig.find({
      productName: { $in: responseProductNames },
      ...tenantDealerFilter(req.user)
    }).lean()).map((config) => [normalizeReportText(config.productName), config]));
    const resolveCurrentStageName = (response) => {
      const submittedStageName = String(response?.stageName || '').trim();
      if (submittedStageName) return submittedStageName;

      const config = configsByProductName.get(normalizeReportText(response?.productName));
      const submittedStageNumber = Number(response?.stageNumber || 0);
      const submittedStage = (config?.stages || []).find((stage) => Number(stage.stageNumber) === submittedStageNumber);
      return String(submittedStage?.stageName || (submittedStageNumber ? `Stage ${submittedStageNumber}` : '')).trim();
    };

    const ensureReport = (reportId, classification) => {
      if (!reports[reportId]) {
        reports[reportId] = {
          reportId,
          productionLine: classification.productionLine,
          reportType: classification.reportType,
          processKey: classification.processKey,
          processName: classification.processName,
          partKey: classification.partKey,
          partName: classification.partName,
          days: makeDays(),
          totals: {
            accepted: 0,
            rejected: 0,
            rework: 0,
            ok: 0,
            notOk: 0,
            output: 0,
            rejection: 0,
            rejectionAndRework: 0,
            rejectionPercent: 0,
            rejectionAndReworkPercent: 0
          },
          rows: {},
          processRows: {}
        };
      }
      return reports[reportId];
    };

    const resolveQuestionnaireLabels = (response, answer, type) => {
      const config = configsByProductName.get(normalizeReportText(response?.productName));
      const stageSource = response?.finalStage ? (config?.finalStages || []) : (config?.stages || []);
      const stage = stageSource.find((item) => Number(item.stageNumber) === Number(response?.stageNumber));
      const formDefinition = type === 'rework'
        ? stage?.reviewForm?.reworkForm
        : stage?.reviewForm?.rejectionForm;
      const questions = formDefinition?.questions || [];
      const answerQuestionId = String(answer?.questionId || '').trim();
      const answerOptionKey = String(answer?.optionKey || '').trim();

      const findNestedQuestion = (rootQuestion, parentOption, nestedQuestions = [], path = [], inheritedMeta = {}) => {
        for (const nestedQuestion of nestedQuestions || []) {
          const nestedQuestionText = String(nestedQuestion?.questionText || nestedQuestion?.label || nestedQuestion?.question || '').trim();
          const nestedQuestionId = String(nestedQuestion?.questionId || nestedQuestion?.id || '').trim();
          for (const nestedOption of nestedQuestion?.options || []) {
            const nestedOptionLabel = String(nestedOption?.label || nestedOption?.value || '').trim();
            const nestedOptionId = String(nestedOption?.optionId || nestedOption?.id || '').trim();
            const nestedOptionMatches = answerOptionKey && [nestedOptionId, nestedOptionLabel].includes(answerOptionKey);
            const nestedMeta = {
              assemblyProcess: nestedOption?.assemblyProcess || nestedQuestion?.assemblyProcess || inheritedMeta.assemblyProcess || '',
              partDetails: nestedOption?.partDetails || nestedQuestion?.partDetails || inheritedMeta.partDetails || ''
            };
            const nextPath = nestedQuestionText && (nestedOptionLabel || answerOptionKey)
              ? [...path, { question: nestedQuestionText, option: nestedOptionLabel || answerOptionKey }]
              : path;
            if (nestedQuestionId === answerQuestionId && nestedOptionMatches) {
              return {
                rootQuestion,
                parentOption,
                subQuestion: nestedQuestionText,
                subOption: nestedOptionLabel || answerOptionKey,
                subQuestionPath: nextPath,
                defectName: nestedOptionLabel || answerOptionKey,
                ...nestedMeta,
                hasSubQuestion: true
              };
            }
            const deeperMatch = findNestedQuestion(rootQuestion, parentOption, nestedOption?.subQuestions || [], nextPath, nestedMeta);
            if (deeperMatch) {
              return {
                ...deeperMatch,
                subQuestion: deeperMatch.subQuestion || nestedQuestionText,
                subOption: deeperMatch.subOption || nestedOptionLabel || answerOptionKey,
                subQuestionPath: deeperMatch.subQuestionPath?.length ? deeperMatch.subQuestionPath : nextPath
              };
            }
          }
          if (nestedQuestionId === answerQuestionId) {
            const currentOption = String(answer?.subOption || '').trim();
            return {
              rootQuestion,
              parentOption,
              subQuestion: nestedQuestionText,
              subOption: currentOption,
              subQuestionPath: nestedQuestionText && currentOption ? [...path, { question: nestedQuestionText, option: currentOption }] : path,
              defectName: String(answer?.defectDetail || answer?.defectType || nestedQuestionText).trim(),
              assemblyProcess: nestedQuestion?.assemblyProcess || inheritedMeta.assemblyProcess || '',
              partDetails: nestedQuestion?.partDetails || inheritedMeta.partDetails || '',
              hasSubQuestion: true
            };
          }
        }
        return null;
      };

      for (const question of questions) {
        const rootQuestion = String(question?.questionText || question?.label || question?.question || '').trim();
        for (const option of question?.options || []) {
          const optionLabel = String(option?.label || option?.value || '').trim();
          const optionId = String(option?.optionId || option?.id || '').trim();
          const optionMatches = answerOptionKey && [optionId, optionLabel].includes(answerOptionKey);

          if (String(question?.questionId || question?.id || '').trim() === answerQuestionId && optionMatches) {
              return {
                rootQuestion,
                parentOption: optionLabel || answerOptionKey,
                assemblyProcess: option?.assemblyProcess || question?.assemblyProcess || '',
                partDetails: option?.partDetails || question?.partDetails || '',
                defectName: '',
                hasSubQuestion: false
              };
          }

          const nestedMatch = findNestedQuestion(rootQuestion, optionLabel || answer?.parentOption || answerOptionKey || 'Unspecified', option?.subQuestions || [], [], {
            assemblyProcess: option?.assemblyProcess || question?.assemblyProcess || '',
            partDetails: option?.partDetails || question?.partDetails || ''
          });
          if (nestedMatch) return nestedMatch;
        }
      }

      return null;
    };

    const getCountAnswers = (answers = [], type, classification, response = {}) => (answers || [])
      .filter((answer) => normalizeReportText(answer?.type) === 'count')
      .map((answer) => {
        const currentLabels = resolveQuestionnaireLabels(response, answer, type) || {};
        const rootQuestion = String(currentLabels.rootQuestion || answer?.rootQuestion || answer?.question || (type === 'rework' ? 'Rework Reason' : 'Rejection Reason')).trim();
        const parentOption = String(currentLabels.parentOption || answer?.parentOption || answer?.optionKey || 'Unspecified').trim();
        const subQuestion = String(currentLabels.subQuestion || answer?.subQuestion || '').trim();
        const subOption = String(currentLabels.subOption || answer?.subOption || '').trim();
        const subQuestionPath = Array.isArray(currentLabels.subQuestionPath) && currentLabels.subQuestionPath.length
          ? currentLabels.subQuestionPath
          : subQuestion && subOption
            ? [{ question: subQuestion, option: subOption }]
            : [];
        const defectName = String(currentLabels.defectName || answer?.defectDetail || answer?.defectType || answer?.question || 'Unspecified').trim();
        const hasSubQuestion = currentLabels.hasSubQuestion ?? (
          Boolean(answer?.rootQuestion || answer?.parentOption || answer?.subQuestion || answer?.subOption)
          && normalizeReportText(answer?.defectDetail || answer?.defectType || answer?.question)
            !== normalizeReportText(answer?.parentOption || answer?.optionKey)
        );
        const processName = String(answer?.assemblyProcess || currentLabels.assemblyProcess || '').trim();
        const partName = String(answer?.partDetails || currentLabels.partDetails || answer?.partName || response?.partName || classification.partName || response?.productName || '').trim();
        const stageName = resolveCurrentStageName(response);
        return {
          key: toKey(`${stageName} ${rootQuestion} ${parentOption} ${partName} ${subQuestion} ${subOption} ${defectName}`),
          stageNumber: Number(response?.stageNumber) || 0,
          stageName,
          questionHeader: rootQuestion,
          questionAnswer: parentOption,
          subQuestion,
          subOption,
          subQuestionPath,
          name: defectName,
          hasSubQuestion,
          processName,
          partName,
          count: toCount(answer?.answer)
        };
      })
      .filter((answer) => answer.count > 0);

    const addDefects = (report, answers, dayIndex) => {
      for (const answer of answers) {
        if (!report.rows[answer.key]) {
          report.rows[answer.key] = {
            defectCode: answer.key,
            questionHeader: answer.questionHeader || '',
            questionAnswer: answer.questionAnswer || '',
            subQuestion: answer.subQuestion || '',
            subOption: answer.subOption || '',
            subQuestionPath: answer.subQuestionPath || [],
            hasSubQuestion: Boolean(answer.hasSubQuestion),
            defectName: answer.name,
            stageNumber: answer.stageNumber || 0,
            stageName: answer.stageName || '',
            assemblyProcess: answer.processName || '',
            partName: answer.partName || '',
            days: Array(daysInMonth).fill(0),
            total: 0
          };
        }
        report.rows[answer.key].days[dayIndex] += answer.count;
        report.rows[answer.key].total += answer.count;
      }
    };

    const addProcessOutput = (report, response, dayIndex, output, rejection) => {
      const partName = String(response?.productName || response?.partName || report.partName || 'Unspecified').trim();
      const processName = String(response?.processName || response?.stageName || report.processName || 'Unspecified').trim();
      addProcessOutputRow(report, partName, processName, dayIndex, output, rejection, response?.stageNumber);
    };

    const addProcessOutputRow = (report, partNameValue, processNameValue, dayIndex, output, rejection, stageNumberValue = 0) => {
      const partName = String(partNameValue || report.partName || 'Unspecified').trim();
      const processName = String(processNameValue || report.processName || 'Unspecified').trim();
      const stageNumber = Number(stageNumberValue) || 0;
      const key = toKey(`${partName} stage-${stageNumber} ${processName}`);
      if (!report.processRows[key]) {
        report.processRows[key] = {
          key,
          partName,
          stageNumber,
          processName,
          days: Array.from({ length: daysInMonth }, () => ({ output: 0, rejection: 0 })),
          totalOutput: 0,
          totalRejection: 0
        };
      }
      report.processRows[key].days[dayIndex].output += output;
      report.processRows[key].days[dayIndex].rejection += rejection;
      report.processRows[key].totalOutput += output;
      report.processRows[key].totalRejection += rejection;
    };

    const addAnswerProcessOutputs = (report, answers, dayIndex, output) => {
      const seenProcessRows = new Set();
      for (const answer of answers) {
        const partName = String(answer.partName || '').trim();
        const processName = String(answer.stageName || answer.processName || '').trim();
        const stageNumber = Number(answer.stageNumber) || 0;
        if (!partName && !processName) continue;
        const key = toKey(`${partName} stage-${stageNumber} ${processName}`);
        if (seenProcessRows.has(key)) continue;
        seenProcessRows.add(key);
        const rejection = answers
          .filter((item) => toKey(`${item.partName || ''} stage-${Number(item.stageNumber) || 0} ${item.stageName || item.processName || ''}`) === key)
          .reduce((sum, item) => sum + toCount(item.count), 0);
        addProcessOutputRow(report, partName, processName, dayIndex, output, rejection, stageNumber);
      }
    };

    for (const response of responses) {
      const classification = getInspectionClassification(response);
      const product = productsByCode.get(response.code);
      const categoryId = product?.category?._id ? String(product.category._id) : '';
      const subcategoryId = product?.subcategory?._id ? String(product.subcategory._id) : '';
      const dynamicReportId = subcategoryId
        ? `product-subcategory-${subcategoryId}`
        : categoryId
          ? `product-category-${categoryId}-all`
          : '';
      const primaryReportId = classification.productionLine && classification.reportType
        ? reportIdFor(classification.productionLine, classification.reportType)
        : '';
      if (!primaryReportId && !dynamicReportId) continue;

      const accepted = toCount(response.acceptedCount);
      const rejected = toCount(response.rejectedCount);
      const rework = toCount(response.reworkCount);
      const isFinalStageSubmission = Boolean(response.finalStage);
      const ok = isFinalStageSubmission ? accepted : 0;
      const notOk = isFinalStageSubmission ? rejected : 0;
      const output = accepted + rejected + rework;
      const dayIndex = Math.max(0, Math.min(daysInMonth - 1, new Date(response.submittedAt).getDate() - 1));
      const inspectionDefects = getCountAnswers(response.responses, 'reject', classification, response);
      const rejectionDefects = getCountAnswers(response.rejectionFormResponses, 'reject', classification, response);
      const reworkDefects = getCountAnswers(response.reworkFormResponses, 'rework', classification, response);
      const reportIds = [];
      const okNotOkReportIds = [];

      if (!isFinalStageSubmission) {
        reportIds.push(...[primaryReportId, dynamicReportId].filter(Boolean));
        if (dynamicReportId) {
          reportIds.push(`${dynamicReportId}-stages`);
          reportIds.push(`${dynamicReportId}-mis`);
          reportIds.push(`${dynamicReportId}-crs`);
          reportIds.push(`${dynamicReportId}-rejection`);
          reportIds.push(`${dynamicReportId}-rework`);
        }
        if (primaryReportId) {
          reportIds.push(`${primaryReportId}-stages`);
        }
        if (classification.reportType === 'helmet-assembly') {
          const line = normalizeReportText(classification.productionLine);
          reportIds.push(`${line}-helmet-assembly-rejection`);
          reportIds.push(`${line}-helmet-assembly-rework`);
          reportIds.push(`stagewise-rejection-performance-${line}`);
        }
      }

      if (isFinalStageSubmission) {
        if (dynamicReportId) {
          okNotOkReportIds.push(`${dynamicReportId}-final-stages`);
          okNotOkReportIds.push(`${dynamicReportId}-ok`);
          okNotOkReportIds.push(`${dynamicReportId}-not-ok`);
        }
        if (primaryReportId) {
          okNotOkReportIds.push(`${primaryReportId}-final-stages`);
        }
        if (classification.reportType === 'helmet-assembly') {
          const line = normalizeReportText(classification.productionLine);
          okNotOkReportIds.push(`${line}-helmet-assembly-ok`);
          okNotOkReportIds.push(`${line}-helmet-assembly-not-ok`);
        }
      }

      for (const reportId of reportIds) {
        const report = ensureReport(reportId, classification);
        const day = report.days[dayIndex];
        day.accepted += accepted;
        day.rejected += rejected;
        day.rework += rework;
        day.ok += ok;
        day.notOk += notOk;
        day.output += output;
        day.rejection += rejected;
        day.rejectionAndRework += rejected + rework;

        report.totals.accepted += accepted;
        report.totals.rejected += rejected;
        report.totals.rework += rework;
        report.totals.ok += ok;
        report.totals.notOk += notOk;
        report.totals.output += output;
        report.totals.rejection += rejected;
        report.totals.rejectionAndRework += rejected + rework;
        const isRejectionReport = reportId.endsWith('-helmet-assembly-rejection');
        const isReworkReport = reportId.endsWith('-helmet-assembly-rework');
        const isDynamicRejectionReport = reportId.endsWith('-rejection');
        const isDynamicCrsReport = reportId.endsWith('-crs');
        const isDynamicReworkReport = reportId.endsWith('-rework');
        const selectedDefects = isRejectionReport || isDynamicRejectionReport || isDynamicCrsReport
          ? rejectionDefects
          : isReworkReport || isDynamicReworkReport
            ? reworkDefects
            : [...inspectionDefects, ...rejectionDefects, ...reworkDefects];
        if (selectedDefects.length) {
          addAnswerProcessOutputs(report, selectedDefects, dayIndex, output);
        } else {
          addProcessOutput(report, response, dayIndex, output, rejected);
        }
        addDefects(
          report,
          selectedDefects,
          dayIndex
        );
      }

      if (isFinalStageSubmission && okNotOkReportIds.length) {
        const stageName = String(classification.processName || response.stageName || '').trim() || 'Manufacturing';
        const partName = String(classification.partName || response.partName || response.partDescription || '').trim() || 'Assembly';
        const processName = String(classification.processName || response.processName || '').trim() || stageName;
        for (const reportId of okNotOkReportIds) {
          const report = ensureReport(reportId, classification);
          const day = report.days[dayIndex];
          const isCombinedFinalStageReport = reportId.endsWith('-final-stages');
          const isOkReport = reportId.endsWith('-ok') && !reportId.endsWith('-not-ok');
          const reportOk = isCombinedFinalStageReport || isOkReport ? ok : 0;
          const reportNotOk = isCombinedFinalStageReport || !isOkReport ? notOk : 0;
          day.output += output;
          day.ok += reportOk;
          day.notOk += reportNotOk;
          day.accepted += reportOk;
          day.rejected += reportNotOk;

          report.totals.output += output;
          report.totals.ok += reportOk;
          report.totals.notOk += reportNotOk;
          report.totals.accepted += reportOk;
          report.totals.rejected += reportNotOk;

          const finalAnswers = isOkReport
            ? getCountAnswers(response.responses, 'reject', classification, response)
            : rejectionDefects;
          if (finalAnswers.length) {
            addAnswerProcessOutputs(report, finalAnswers, dayIndex, output);
            addDefects(report, finalAnswers, dayIndex);
            continue;
          }

          const rowLabel = isOkReport ? 'OK' : 'Not OK';
          const rowValue = isOkReport ? ok : notOk;
          const rowKey = `${stageName}|${partName}|${processName}|${rowLabel}`;
          if (!report.rows[rowKey]) {
            report.rows[rowKey] = {
              defectCode: rowKey,
              questionHeader: 'Final Stage',
              questionAnswer: rowLabel,
              subQuestion: '',
              subOption: '',
              subQuestionPath: [],
              hasSubQuestion: false,
              defectName: rowLabel,
              stageName,
              assemblyProcess: processName,
              partName,
              days: Array(daysInMonth).fill(0),
              total: 0
            };
          }
          report.rows[rowKey].days[dayIndex] += rowValue;
          report.rows[rowKey].total += rowValue;
        }
      }
    }

    for (const report of Object.values(reports)) {
      for (const day of report.days) {
        day.rejectionPercent = day.output ? Number(((day.rejection / day.output) * 100).toFixed(2)) : 0;
        day.rejectionAndReworkPercent = day.output
          ? Number(((day.rejectionAndRework / day.output) * 100).toFixed(2))
          : 0;
      }
      report.totals.rejectionPercent = report.totals.output
        ? Number(((report.totals.rejection / report.totals.output) * 100).toFixed(2))
        : 0;
      report.totals.rejectionAndReworkPercent = report.totals.output
        ? Number(((report.totals.rejectionAndRework / report.totals.output) * 100).toFixed(2))
        : 0;
      report.rows = Object.values(report.rows).sort((a, b) =>
        Number(a.stageNumber || 0) - Number(b.stageNumber || 0) ||
        a.stageName.localeCompare(b.stageName) ||
        a.partName.localeCompare(b.partName) ||
        a.defectName.localeCompare(b.defectName)
      );
      report.processRows = Object.values(report.processRows).sort((a, b) =>
        Number(a.stageNumber || 0) - Number(b.stageNumber || 0) ||
        a.stageName?.localeCompare(b.stageName || '') ||
        a.processName.localeCompare(b.processName) ||
        a.partName.localeCompare(b.partName)
      );
    }

    res.json({ month, year, daysInMonth, reports });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.backfillMisClassification = async (req, res) => {
  try {
    const query = {
      $or: [
        { productionLine: { $exists: false } },
        { productionLine: '' },
        { reportType: { $exists: false } },
        { reportType: '' }
      ]
    };
    const responses = await InspectionFormResponse.find(await scopedInspectionResponseQuery(req.user, query))
      .select('productName code partDescription stageName formName productionLine reportType processKey processName partKey partName')
      .lean();

    const operations = responses
      .map((response) => ({
        response,
        classification: getInspectionClassification(response)
      }))
      .filter(({ classification }) => classification.productionLine && classification.reportType)
      .map(({ response, classification }) => ({
        updateOne: {
          filter: { _id: response._id },
          update: { $set: classification }
        }
      }));

    if (operations.length) {
      await InspectionFormResponse.bulkWrite(operations, { ordered: false });
    }

    res.json({
      scanned: responses.length,
      updated: operations.length,
      skipped: responses.length - operations.length
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.syncMisTaxonomy = async (req, res) => {
  try {
    const configs = await ManufacturingConfig.find(tenantDealerFilter(req.user));
    let configsUpdated = 0;
    let stagesUpdated = 0;
    let stagesSkipped = 0;

    for (const config of configs) {
      let changed = false;
      config.stages = config.stages.map((stage) => {
        const classification = getInspectionClassification({
          ...stage.toObject(),
          productName: config.productName,
          stageName: stage.stageName,
          processName: stage.processName || stage.stageName,
          partName: stage.partName || config.productName
        });
        if (!classification.productionLine || !classification.reportType) {
          stagesSkipped += 1;
          return stage;
        }
        const current = stage.toObject();
        const differs = Object.entries(classification).some(([key, value]) => String(current[key] || '') !== String(value || ''));
        if (!differs) return stage;
        changed = true;
        stagesUpdated += 1;
        return { ...current, ...classification };
      });
      if (changed) {
        await config.save();
        configsUpdated += 1;
      }
    }

    const responseQuery = {
      $or: [
        { productionLine: { $exists: false } },
        { productionLine: '' },
        { reportType: { $exists: false } },
        { reportType: '' }
      ]
    };
    const responses = await InspectionFormResponse.find(responseQuery)
      .select('productName code partDescription stageName formName productionLine reportType processKey processName partKey partName')
      .lean();
    const responseOperations = responses
      .map((response) => ({
        response,
        classification: getInspectionClassification(response)
      }))
      .filter(({ classification }) => classification.productionLine && classification.reportType)
      .map(({ response, classification }) => ({
        updateOne: {
          filter: { _id: response._id },
          update: { $set: classification }
        }
      }));
    if (responseOperations.length) {
      await InspectionFormResponse.bulkWrite(responseOperations, { ordered: false });
    }

    res.json({
      configsScanned: configs.length,
      configsUpdated,
      stagesUpdated,
      stagesSkipped,
      responsesScanned: responses.length,
      responsesUpdated: responseOperations.length,
      responsesSkipped: responses.length - responseOperations.length
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getMisTaxonomy = async (req, res) => {
  res.json({
    productionLines: ['D1', 'D2', 'D3', 'D4'],
    reportTypes: [
      { value: 'helmet-assembly', label: 'Helmet Assembly' },
      { value: 'visor-moulding', label: 'Visor Moulding' },
      { value: 'visor-mechanism-top-moulding', label: 'Visor Mechanism Top Moulding' },
      { value: 'visor-coating', label: 'Visor Coating' },
      { value: 'shell-moulding', label: 'Shell Moulding' },
      { value: 'chin-cover-moulding', label: 'Chin Cover Moulding' },
      { value: 'spoiler-moulding', label: 'Spoiler Moulding' },
      { value: 'stagewise-rejection', label: 'Stagewise Rejection' },
      { value: 'bop-parts-receipt', label: 'BOP Parts Receipt' }
    ]
  });
};

exports.getInspectorPendingSubmissions = async (req, res) => {
  try {
    if (!['inspector', 'admin', 'superadmin'].includes(req.user?.role)) {
      return res.status(403).json({ message: 'Access denied. Inspector only.' });
    }

    const verifiedIds = await InspectorVerification.distinct(
      'employeeSubmissionId',
      await scopedVerificationQuery(req.user, {})
    );
    const query = await scopedInspectionResponseQuery(req.user, {
      _id: { $nin: verifiedIds },
      acceptedCount: { $gt: 0 }
    });

    const responses = await InspectionFormResponse.find(query)
      .sort({ submittedAt: -1, createdAt: -1 })
      .limit(250)
      .lean();

    const scoped = [];
    for (const response of responses) {
      if (await canInspectorVerifySubmission(req.user, response)) {
        scoped.push(await buildInspectorSubmissionPayload(response));
      }
    }

    res.json({ submissions: scoped });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.submitInspectorVerification = async (req, res) => {
  try {
    if (!['inspector', 'admin', 'superadmin'].includes(req.user?.role)) {
      return res.status(403).json({ message: 'Access denied. Inspector only.' });
    }

    const { employeeSubmissionId, inspectorAcceptedCount, remarks = '' } = req.body;
    if (!mongoose.Types.ObjectId.isValid(String(employeeSubmissionId || ''))) {
      return res.status(400).json({ message: 'employeeSubmissionId is required' });
    }

    const verifiedCount = Number(inspectorAcceptedCount);
    if (!Number.isFinite(verifiedCount) || verifiedCount < 0) {
      return res.status(400).json({ message: 'inspectorAcceptedCount cannot be negative' });
    }

    const response = await InspectionFormResponse.findOne(await scopedInspectionResponseQuery(req.user, { _id: employeeSubmissionId })).lean();
    if (!response) return res.status(404).json({ message: 'Employee submission not found' });

    const allowed = await canInspectorVerifySubmission(req.user, response);
    if (!allowed) {
      return res.status(403).json({ message: 'You are not assigned to verify this product stage' });
    }

    const existing = await InspectorVerification.findOne({ employeeSubmissionId });
    if (existing) {
      return res.status(409).json({ message: 'This employee submission has already been verified' });
    }

    const employeeAcceptedCount = Number(response.acceptedCount || 0);
    const difference = verifiedCount - employeeAcceptedCount;
    const verificationStatus = getVerificationStatus(difference);
    const processingStage = await ProcessingStage.findOne({
      code: response.code,
      stageNumber: response.stageNumber,
      ...tenantDealerFilter(req.user)
    }).sort({ processedAt: -1, createdAt: -1 }).lean();

    const verification = await InspectorVerification.create({
      productId: response.productId || response.code || '',
      processingStageId: processingStage?._id || null,
      employeeSubmissionId: response._id,
      employeeId: response.employee,
      inspectorId: req.user._id,
      employeeAcceptedCount,
      inspectorAcceptedCount: verifiedCount,
      employeeRejectedCount: Number(response.rejectedCount || 0),
      employeeReworkCount: Number(response.reworkCount || 0),
      difference,
      verificationStatus,
      remarks: String(remarks || '').trim(),
      verifiedAt: new Date(),
      tenantId: req.user.dealerId || null,
      organizationId: req.user.dealerId || null
    });

    res.status(201).json({
      verification,
      submission: await buildInspectorSubmissionPayload(response, verification)
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ message: 'This employee submission has already been verified' });
    }
    res.status(500).json({ message: error.message });
  }
};

exports.getInspectorVerificationLogs = async (req, res) => {
  try {
    if (!['inspector', 'admin', 'superadmin'].includes(req.user?.role)) {
      return res.status(403).json({ message: 'Access denied. Inspector only.' });
    }

    const query = await scopedVerificationQuery(req.user, {});

    const logs = await InspectorVerification.find(query)
      .populate('employeeSubmissionId')
      .populate('employeeId', 'name username email')
      .populate('inspectorId', 'name username email')
      .sort({ verifiedAt: -1 })
      .limit(250)
      .lean();

    const verificationLogs = [];
    for (const log of logs) {
      const response = log.employeeSubmissionId;
      if (!response) continue;
      verificationLogs.push({
        ...(await buildInspectorSubmissionPayload(response, log)),
        inspectorName: log.inspectorId?.name || log.inspectorId?.username || log.inspectorId?.email || 'Inspector',
        verificationId: log._id
      });
    }

    res.json({ logs: verificationLogs });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
