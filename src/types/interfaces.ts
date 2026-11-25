export type PlatformName = 'iOS' | 'macOS' | 'tvOS' | 'watchOS';
export type PlatformDeclaration = '.iOS' | '.macOS' | '.tvOS' | '.watchOS';
export type ProductType = '.library' | '.executable';
export type TargetSPMType = '.target' | '.testTarget';

// Where a build/run/debug targets: an iOS simulator, a physical iOS device, or the host Mac.
export type DestinationType = 'simulator' | 'device' | 'mac';

export interface DeploymentTarget {
    platform: PlatformName;
    version: string;
}

export type PackageRequirement = Record<string, string>;

export interface NativeTarget {
    name: string;
    productName: string;
    productType: string;
    packageProductDependencyIds: string[];
    buildConfigurationListId: string;
    fileSystemSynchronizedGroupIds: string[];
}

export interface BasePackageReference {
    id: string;
    name: string;
}

export interface RemoteSwiftPackageReference extends BasePackageReference {
    type: 'remote';
    url?: string;
    requirement?: PackageRequirement;
}

export interface LocalSwiftPackageReference extends BasePackageReference {
    type: 'local';
    path: string;
}

export type SwiftPackageReference = RemoteSwiftPackageReference | LocalSwiftPackageReference;

export interface SwiftPackageProductDependency {
    id: string;
    productName: string;
    packageRef: string | null;
    packageName: string | null;
}

export interface ProductDefinition {
    type: ProductType;
    name: string;
    targets: string[];
}

export interface TargetDefinition {
    name: string;
    productName: string;
    productType: string;
    spmType: TargetSPMType;
    path: string;
    isTest: boolean;
    dependencies: string[];
}

export interface TargetOutput {
    spmType: TargetSPMType;
    name: string;
    path: string;
    dependencies?: string[];
    /** The target's sources, relative to its path, where they are named: folders and files. */
    sources?: string[];
    resources?: ResourceOutput[];
    swiftSettings?: string[];
    linkerSettings?: string[];
    cSettings?: string[];
    exclude?: string[];
}

export interface BuildPackageSwiftOptions {
    packageName: string;
    swiftVersion: string;
    platforms: DeploymentTarget[];
    products: ProductDefinition[];
    dependencies: string[];
    targets: TargetOutput[];
    defaultLocalization?: string;
    /** Swift lines emitted between `import PackageDescription` and the Package literal. */
    preamble?: string;
}

export interface SwiftSettingsInput {
    projectSettings: BuildSettings | null;
    targetSettings: BuildSettings | null;
    /** Xcode configuration the settings were resolved from ("Debug"/"Release"). */
    configurationName: string;
    /** Never applied to the language mode, which must not declare a version the project never named. */
    fallbackSwiftVersion: string;
    /**
     * The `swift-tools-version` the manifest will declare; gates which first-class
     * SwiftSetting factories exist. Same value as `fallbackSwiftVersion` today, but not
     * the same meaning.
     */
    toolsVersion: string;
    /** Reports build settings the flag table doesn't cover. */
    logger?: (message: string) => void;
    /** Shared across one generation's targets so a project-level setting is reported once. */
    reportedSettings?: Set<string>;
}

/** The Swift compiler flags a target's build settings ask for, as plain values. */
export interface SwiftFlagModel {
    /** The language version as `-swift-version` takes it (`4`, `4.2`, `5`, `6`); undefined when the project names none. */
    languageVersion: string | undefined;
    /** Active compilation conditions, the project's and the target's merged; `DEBUG` is among them when set. */
    conditions: string[];
    /** OTHER_SWIFT_FLAGS, merged the same way. */
    otherFlags: string[];
    /** What the setting table yields: one group per flag with its value, in table order. */
    tableFlags: string[][];
}

export interface BuildSettings {
    configurationName: string;
    targetId: string | null;
    /**
     * Every string or list setting as plutil reads it: unquoted and unescaped, a list literal as a list,
     * `$(inherited)` kept, keys in code-point order. Callers run `parseListValue` themselves.
     */
    raw: Record<string, string | string[]>;
    swiftVersion?: string;
    strictConcurrency?: string;
    swiftActiveCompilationConditions?: string[];
    otherSwiftFlags?: string[];
    gccPreprocessorDefinitions?: string[];
    headerSearchPaths?: string[];
    bundleIdentifier?: string;
    productName?: string;
    supportedPlatforms?: string;
    sdkRoot?: string;
    macosxDeploymentTarget?: string;
}

export interface SwiftSettingsOutput {
    type: '.define' | '.unsafeFlags' | '.enableUpcomingFeature';
    value: string | string[];
    condition?: string;
}

export interface LinkerSettingsOutput {
    type: '.linkedFramework' | '.linkedLibrary';
    value: string;
}

export interface ResourceOutput {
    type: '.process' | '.copy';
    path: string;
}

export interface TargetBuildPhases {
    sourcesBuildPhaseId?: string;
    frameworksBuildPhaseId?: string;
    resourcesBuildPhaseId?: string;
}

export interface PBXBuildFile {
    id: string;
    fileRef: string;
}

export interface PBXFileReference {
    id: string;
    name: string;
    path: string;
    sourceTree?: string;
    lastKnownFileType?: string;
}

export interface TargetDependencyInfo {
    targetId: string;
    targetName: string;
}

export interface BuildTaskConfig {
    projectFile: string;
    schemeName: string;
    targetName: string;
    productName: string;
    simulatorDevice: string;
    simulatorUdid: string;
    isPhysicalDevice?: boolean;
    deviceIdentifier?: string;
    // Authoritative destination discriminator. When absent (legacy stored
    // configs), derive via getDestinationType() from isPhysicalDevice.
    destinationType?: DestinationType;
    // Build-time only: suffixes PRODUCT_BUNDLE_IDENTIFIER via an xcodebuild
    // override so the dev app installs beside the shipping one. Never writes pbxproj.
    devBundleId?: boolean;
    // Read through buildConfigurationOf(): absent (a selection stored before the choice existed) builds Debug.
    buildConfiguration?: string;
}

export interface SwiftFormatConfig {
    enabled: boolean;
    path: string;
    formatOnSave: boolean;
    lintMode: boolean;
    disabledRules: string[];
    enabledRules: string[];
    indentation: 'spaces' | 'tabs';
    indentationCount: number;
    lineLength: number;
    maximumBlankLines: number;
    respectsExistingLineBreaks: boolean;
    lineBreakBeforeControlFlowKeywords: boolean;
    lineBreakBeforeEachArgument: boolean;
    lineBreakBeforeEachGenericRequirement: boolean;
    lineBreakAroundMultilineExpressionChainComponents: boolean;
    lineBreakBeforeSwitchCaseBody: boolean;
    lineBreakBetweenDeclarationAttributes: boolean;
    indentConditionalCompilationBlocks: boolean;
    indentSwitchCaseLabels: boolean;
    fileScopedDeclarationPrivacy: 'private' | 'fileprivate';
    multiElementCollectionTrailingCommas: boolean;
    prioritizeKeepingFunctionOutputTogether: boolean;
    spacesAroundRangeFormationOperators: boolean;
    spacesBeforeEndOfLineComments: number;
    reflowMultilineStringLiterals: 'never' | 'always';
}

export interface SwiftFormatRule {
    identifier: string;
    enabled: boolean;
    isDefault: boolean;
}
