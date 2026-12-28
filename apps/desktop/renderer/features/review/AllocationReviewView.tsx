import React from 'react';
import { ClipboardCheck } from 'lucide-react';
import { AllocationReviewPanel } from '../patta/AllocationReviewPanel';
import { useWorkbookStore } from '../../store/workbookStore';
import { useAuthStore } from '../../store/authStore';
import { isAllocationReviewer } from './useAllocationReviewCount';
import './allocationReview.css';

/** Dedicated page for patta submissions the server held for review. */
export const AllocationReviewView: React.FC = () => {
  const companyId = useWorkbookStore((s) => s.licenseStatus?.companyId || 'company_main');
  const role = useAuthStore((s) => s.role || '');
  const reviewer = isAllocationReviewer(role);

  return (
    <div className="phase-b-view ar-page">
      <header className="ar-header">
        <div className="ar-header-icon">
          <ClipboardCheck size={24} aria-hidden="true" />
        </div>
        <div>
          <h1>Ko‘rib chiqish</h1>
          <div className="ar-subtitle">
            {reviewer
              ? 'Barcha kompyuterlardan server qabul qilmagan pattalar. Tekshiring va bekor qiling — keyin patta to‘g‘ri ma’lumot bilan qayta kiritiladi.'
              : 'Shu kompyuterda kiritilgan, server qabul qilmagan pattalar. Pattani «Patta» oynasida to‘g‘ri miqdor bilan qayta jo‘nating yoki admin/hisobchi bekor qilishini kuting.'}
          </div>
        </div>
      </header>
      <AllocationReviewPanel companyId={companyId} canCancel={reviewer} variant="page" />
    </div>
  );
};
