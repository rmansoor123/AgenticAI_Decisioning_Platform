import { useState, useEffect } from 'react'
import { Link, useLocation } from 'react-router-dom'
import {
  Shield, Activity, Database, Brain, Cog, FlaskConical,
  Home, RefreshCw, Menu, X, ChevronDown, Server, Bot, Users, ShieldAlert, Eye, BookOpen, FolderOpen,
  Settings, Package, DollarSign, UserCog, Truck, RotateCcw, Layers, ShieldCheck, Tag, Wrench, TrendingUp, Fingerprint
} from 'lucide-react'
import Chatbot from './Chatbot'

const API_BASE = '/api'

/** On a phone the open menu leaves no room for the page: it starts closed, and choosing a link closes it. */
const isPhone = () => window.innerWidth < 768

export default function Layout({ children, wsConnected }) {
  const location = useLocation()
  const [sidebarOpen, setSidebarOpen] = useState(() => !isPhone())
  const onLink = () => { if (isPhone()) setSidebarOpen(false) }
  const [metrics, setMetrics] = useState(null)

  useEffect(() => {
    fetch(`${API_BASE}/metrics`)
      .then(res => res.json())
      .then(data => data.success && setMetrics(data.data))
      .catch(() => {})
  }, [])

  const navigation = [
    { name: 'Dashboard', href: '/', icon: Home },
    {
      name: 'Seller Lifecycle',
      href: '/onboarding',
      icon: ShieldCheck,
      color: 'text-blue-400',
      children: [
        { name: 'Onboarding', href: '/onboarding', phase: 'Pre-Launch' },
        { name: 'Live Onboarding', href: '/onboarding/live' },
        { name: 'Account Setup', href: '/account-setup' },
        { name: 'Live Account Setup', href: '/account-setup/live' },
        { name: 'Item Setup', href: '/item-setup' },
        { name: 'Live Item Setup', href: '/item-setup/live' },
        { name: 'Listings', href: '/listing' },
        { name: 'Live Listing Review', href: '/listing/live' },
        { name: 'Pricing', href: '/pricing' },
        { name: 'Live Pricing Review', href: '/pricing/live' },
        { name: 'Transaction', href: '/flow', phase: 'Live Operations' },
        { name: 'Live Transaction Risk', href: '/transaction/live' },
        { name: 'Payment', href: '/payment/live' },
        { name: 'Payout', href: '/payout' },
        { name: 'Live Payout Review', href: '/payout/live' },
        { name: 'Shipping', href: '/shipping' },
        { name: 'Live Shipping Review', href: '/shipping/live' },
        { name: 'Returns', href: '/returns' },
        { name: 'Live Return Review', href: '/returns/live' },
        { name: 'Profile Updates', href: '/profile-updates', phase: 'Security' },
        { name: 'Live Profile Review', href: '/profile-updates/live' },
        { name: 'Compliance', href: '/compliance/live', phase: 'Extended' },
        { name: 'Network Intelligence', href: '/network/live' },
        { name: 'Review Integrity', href: '/review/live' },
        { name: 'Behavioral Analytics', href: '/behavioral/live' },
        { name: 'Buyer Trust', href: '/buyer-trust' },
        { name: 'Live Buyer Check', href: '/buyer-trust/live' },
        { name: 'Policy Enforcement', href: '/policy/live' },
        { name: 'Seller Journey', href: '/seller-journey', phase: 'Cross-Domain' }
      ]
    },
    {
      name: 'Account Security',
      href: '/ato',
      icon: Fingerprint,
      color: 'text-orange-400',
      children: [
        { name: 'ATO Overview', href: '/ato' },
        { name: 'Recovery Cases', href: '/ato/recovery' },
        { name: 'Campaigns', href: '/ato/campaigns' },
        { name: 'ATO Benchmark', href: '/ato/benchmark' },
        { name: 'Live ATO Detection', href: '/ato/live' }
      ]
    },
    {
      name: 'Risk Operations',
      href: '/risk-profiles',
      icon: ShieldAlert,
      color: 'text-red-400',
      children: [
        { name: 'Risk Profiles', href: '/risk-profiles' },
        { name: 'Risk Lifecycle', href: '/seller-risk' },
        { name: 'Network Analysis', href: '/seller-network' },
        { name: 'Risk Rules', href: '/risk-rules' },
        { name: 'Rules Repository', href: '/rules-repository' },
        { name: 'Case Queue', href: '/case-queue' },
        { name: 'Prompt Library', href: '/prompt-library' },
        { name: 'Feedback Review', href: '/feedback-review' }
      ]
    },
    {
      name: 'Seller Tools',
      href: '/seller-tools/segmentation',
      icon: UserCog,
      color: 'text-teal-400',
      children: [
        { name: 'Seller Segmentation', href: '/seller-tools/segmentation' }
      ]
    },
    {
      name: 'Growth & Engagement',
      href: '/growth',
      icon: TrendingUp,
      color: 'text-green-400',
      children: [
        { name: 'Growth Platform', href: '/growth' }
      ]
    },
    {
      name: 'Financial Operations',
      href: '/financial/payments',
      icon: DollarSign,
      color: 'text-amber-400',
      children: [
        { name: 'Payment Processing', href: '/financial/payments' },
        { name: 'Billing & Fees', href: '/financial/billing' },
        { name: 'Invoicing', href: '/financial/invoicing' },
        { name: 'Financial Platform', href: '/financial-platform' }
      ]
    },
    {
      name: 'Education',
      href: '/education',
      icon: BookOpen,
      color: 'text-emerald-400',
      children: [
        { name: 'Technology Reference', href: '/education' },
        { name: 'Architecture Guide', href: '/education/architecture' },
        { name: 'Platform Roadmap', href: '/education/roadmap' },
        { name: 'Industry Tech Stacks', href: '/education/tech-stacks' },
        { name: 'AI Safety & Risks', href: '/education/ai-safety' }
      ]
    },
    {
      name: 'Trust & Safety',
      href: '/trust-safety',
      icon: ShieldAlert,
      color: 'text-rose-400',
      children: [
        { name: 'Command Center', href: '/trust-safety' },
        { name: 'Agent Guardrails', href: '/trust-safety/guardrails' },
        { name: 'Policy Manager', href: '/trust-safety/policies' },
        { name: 'Cascade Inspector', href: '/trust-safety/inspector' },
        { name: 'Messaging Sandbox', href: '/trust-safety/messaging' },
        { name: 'Content Moderation', href: '/trust-safety/content-moderation' },
        { name: 'Review Queue', href: '/trust-safety/review' },
        { name: 'Safety Lab', href: '/trust-safety/lab' },
        { name: 'Red Team Lab', href: '/trust-safety/redteam' },
        { name: 'Governance', href: '/trust-safety/governance' },
        { name: 'Payments Overview', href: '/payments' },
        { name: 'Payment Checkouts', href: '/payments/checkouts' },
        { name: 'Payment Disputes', href: '/payments/disputes' },
        { name: 'Payment Losses', href: '/payments/losses' },
        { name: 'Payment Campaigns', href: '/payments/campaigns' },
        { name: 'Payments Benchmark', href: '/payments/benchmark' },
        { name: 'KYA Overview', href: '/kya' },
        { name: 'KYA Operators', href: '/kya/operators' },
        { name: 'KYA Agents & Keys', href: '/kya/agents' },
        { name: 'KYA Mandates', href: '/kya/mandates' },
        { name: 'KYA Verifications', href: '/kya/verifications' },
        { name: 'KYA Agent Farms', href: '/kya/farms' },
        { name: 'KYA Liability', href: '/kya/liability' },
        { name: 'KYA Benchmark', href: '/kya/benchmark' }
      ]
    },
    {
      name: 'AI Training Lab',
      href: '/training-lab',
      icon: FlaskConical,
      color: 'text-indigo-400',
      children: [
        { name: 'Training Pipeline', href: '/training-lab' },
        { name: 'RL Environments', href: '/training-lab/environments' },
        { name: 'Evaluation', href: '/training-lab/evaluation' },
        { name: 'Datasets', href: '/training-lab/datasets' }
      ]
    },
    {
      name: 'Platform',
      href: '/data',
      icon: Layers,
      color: 'text-purple-400',
      children: [
        { name: 'Data Foundation', href: '/data' },
        { name: 'ML Models', href: '/ml' },
        { name: 'Decision Engine', href: '/decisions' },
        { name: 'Experimentation', href: '/experiments' },
        { name: 'Transaction Flow', href: '/flow-detail' },
        { name: 'Agentic AI', href: '/agents' },
        { name: 'Streaming Pipeline', href: '/streaming' },
        { name: 'RAG Evaluation', href: '/rag-evaluation' },
        { name: 'Observability', href: '/observability' },
        { name: 'Autonomous Agents', href: '/autonomous' },
        { name: 'Prompt Library', href: '/prompt-library' },
        { name: 'ML Training', href: '/ml/training' },
        { name: 'Developer Tools', href: '/dev-tools' },
        { name: 'Data Connectors', href: '/data-connectors' },
        { name: 'Platform Reliability', href: '/platform/reliability' },
        { name: 'Developer Portal', href: '/developer-portal' }
      ]
    }
  ]

  const NavItem = ({ item }) => {
    const childMatch = item.children?.some(c => location.pathname === c.href)
    const [expanded, setExpanded] = useState((location.pathname.startsWith(item.href) && item.href !== '/') || childMatch)
    const isActive = location.pathname === item.href || (item.href !== '/' && location.pathname.startsWith(item.href)) || childMatch

    return (
      <div>
        <div className="flex items-center">
          <Link
            to={item.href}
            onClick={onLink}
            className={`flex-1 flex items-center gap-3 px-3 py-2 rounded-lg transition-colors ${
              isActive
                ? 'bg-indigo-500/20 text-white'
                : 'text-gray-400 hover:text-white hover:bg-gray-800'
            }`}
          >
            <item.icon className={`w-5 h-5 ${item.color || ''}`} />
            {sidebarOpen && <span className="text-sm font-medium">{item.name}</span>}
          </Link>
          {item.children && sidebarOpen && (
            <button
              onClick={() => setExpanded(!expanded)}
              className="p-2 text-gray-400 hover:text-white"
            >
              <ChevronDown className={`w-4 h-4 transition-transform ${expanded ? 'rotate-180' : ''}`} />
            </button>
          )}
        </div>
        {item.children && expanded && sidebarOpen && (
          <div className="ml-8 mt-1 space-y-1">
            {item.children.map((child, idx) => (
              <div key={child.href}>
                {child.phase && (
                  <div className={`text-[10px] uppercase tracking-wider text-gray-600 font-semibold ${idx > 0 ? 'mt-3' : ''} mb-1 px-3`}>
                    {child.phase}
                  </div>
                )}
                <Link
                  to={child.href}
                  onClick={onLink}
                  className={`block px-3 py-1.5 text-sm rounded-lg transition-colors ${
                    location.pathname === child.href
                      ? 'bg-gray-800 text-white'
                      : 'text-gray-500 hover:text-gray-300'
                  }`}
                >
                  {child.name}
                </Link>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-[#0a0a0f] text-gray-100 flex">
      {/* Sidebar */}
      <aside className={`${sidebarOpen ? 'w-64' : 'w-16'} border-r border-gray-800 bg-[#0d0d14] flex flex-col transition-all duration-300`}>
        <div className="p-4 border-b border-gray-800 flex items-center justify-between">
          <Link to="/" onClick={onLink} className="flex items-center gap-3">
            <div className="p-2 bg-gradient-to-br from-indigo-500 to-purple-600 rounded-xl">
              <Shield className="w-5 h-5 text-white" />
            </div>
            {sidebarOpen && (
              <div>
                <h1 className="text-lg font-bold text-white">Fraud Shield</h1>
                <p className="text-[10px] text-gray-500">Risk Platform</p>
              </div>
            )}
          </Link>
          <button aria-label={sidebarOpen ? 'Close the menu' : 'Open the menu'} onClick={() => setSidebarOpen(!sidebarOpen)} className="p-1 text-gray-400 hover:text-white">
            {sidebarOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
          {navigation.map(item => (
            <NavItem key={item.href} item={item} />
          ))}
        </nav>

        {sidebarOpen && (
          <div className="p-4 border-t border-gray-800">
            <div className={`flex items-center gap-2 px-3 py-2 rounded-lg ${wsConnected ? 'bg-emerald-500/10' : 'bg-amber-500/10'}`}>
              <div className={`w-2 h-2 rounded-full ${wsConnected ? 'bg-emerald-400' : 'bg-amber-400'} pulse-glow`} />
              <span className={`text-xs ${wsConnected ? 'text-emerald-400' : 'text-amber-400'}`}>
                {wsConnected ? 'Live' : 'Connecting...'}
              </span>
            </div>
          </div>
        )}
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {/* Top Bar */}
        <header className="h-14 border-b border-gray-800 bg-[#0d0d14]/80 backdrop-blur-xl flex items-center justify-between px-6">
          <div className="flex items-center gap-4">
            <span className="text-sm text-gray-400">
              {navigation.find(n => location.pathname.startsWith(n.href) && n.href !== '/')?.name || 'Dashboard'}
            </span>
          </div>

          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2 text-sm text-gray-400">
              <Activity className="w-4 h-4" />
              <span>{(metrics?.transactions?.total || 0).toLocaleString()} txns</span>
            </div>
            <button className="p-2 hover:bg-gray-800 rounded-lg transition-colors">
              <RefreshCw className="w-4 h-4 text-gray-400" />
            </button>
          </div>
        </header>

        {/* Page Content */}
        <main className="flex-1 overflow-auto p-6">
          {children}
        </main>
      </div>

      {/* Chatbot */}
      <Chatbot />
    </div>
  )
}
